"""Transcription settings HTTP routes, connection test, upload gates and note transcript precision."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
from sqlmodel import Session, select

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import LLMProviderConfig, TaskJob, TranscriptionSettingsRow
from app.document_parsing import note_routes, task_routes, upload_routes
from app.document_parsing import routes as combined_routes
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import STT_NOT_READY_MESSAGE
from app.notes import note_helpers
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from app.transcription import endpoint_stt_service
from app.transcription.endpoint_stt_service import (
    CONNECTION_TEST_AUDIO,
    CONNECTION_TEST_AUDIO_SECONDS,
    CONNECTION_TEST_TIMEOUT_SECONDS,
    ConnectionTestResult,
)
from app.transcription.settings_service import read_settings
from tests.conftest import create_user, delete_user


def add_endpoint(clerk_user_id: str, endpoint_id: str = "whisper", **fields) -> LLMProviderConfig:
    values = dict(
        display_name="My Whisper",
        driver="openai_chat",
        base_url="https://stt.example/v1",
        models_url="",
        api_key="test-key",
        default_model="whisper-large-v3",
        model_ids=["whisper-large-v3"],
        is_active=False,
        enabled=True,
    )
    values.update(fields)
    with Session(engine) as session:
        row = LLMProviderConfig(clerk_user_id=clerk_user_id, provider_id=endpoint_id, **values)
        session.add(row)
        session.commit()
        session.refresh(row)
        return row


def _clean_local_user_rows() -> None:
    clerk_user_id = settings.LOCAL_USER_CLERK_ID
    with Session(engine) as session:
        for row in session.exec(
            select(TranscriptionSettingsRow).where(TranscriptionSettingsRow.clerk_user_id == clerk_user_id)
        ).all():
            session.delete(row)
        for row in session.exec(
            select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == clerk_user_id)
        ).all():
            session.delete(row)
        for job in session.exec(select(TaskJob).where(TaskJob.clerk_user_id == clerk_user_id)).all():
            session.delete(job)
        session.commit()
    tasks_parent = Path(resolve_user_task_folder(settings.LOCAL_USER_USERNAME, "any")).parent
    if tasks_parent.exists():
        shutil.rmtree(tasks_parent, ignore_errors=True)


@pytest.fixture
def local(client, self_hosted_edition):
    ensure_local_user()
    _clean_local_user_rows()
    yield client, settings.LOCAL_USER_USERNAME, settings.LOCAL_USER_CLERK_ID
    _clean_local_user_rows()


def _delete_endpoint(clerk_user_id: str, endpoint_id: str) -> None:
    with Session(engine) as session:
        row = session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == clerk_user_id,
                LLMProviderConfig.provider_id == endpoint_id,
            )
        ).first()
        if row is not None:
            session.delete(row)
            session.commit()


def _put_settings(client, **fields):
    """Save against the version just loaded, like a client page does."""
    current = client.get("/api/stt/settings").json()["settings"]
    payload = {
        "base_updated_at": current["updated_at"] if current is not None else None,
        **fields,
    }
    return client.put("/api/stt/settings", json=payload)


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("get", "/api/stt/settings", None),
        (
            "put",
            "/api/stt/settings",
            {
                "base_updated_at": None,
                "endpoint_id": "whisper",
                "model": "whisper-large-v3",
                "language": "",
                "chunk_seconds": None,
                "parallel": None,
            },
        ),
        ("post", "/api/stt/settings/test", {"endpoint_id": "whisper", "model": "whisper-large-v3", "language": ""}),
    ],
)
def test_hosted_edition_rejects_all_transcription_settings_routes(authenticated_client, method, path, body):
    kwargs = {"json": body} if body is not None else {}
    response = getattr(authenticated_client, method)(path, **kwargs)

    assert response.status_code == 403
    assert response.json()["detail"] == "Transcription is managed by the server in the hosted edition"


def test_get_without_settings_reports_not_configured(local):
    client, _, _ = local

    response = client.get("/api/stt/settings")

    assert response.status_code == 200
    assert response.json() == {
        "settings": None,
        "issue": {"code": "not_configured", "message": STT_NOT_READY_MESSAGE},
    }


def test_put_saves_settings_and_get_reports_ready(local):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)

    response = client.put(
        "/api/stt/settings",
        json={
            "base_updated_at": None,
            "endpoint_id": "whisper",
            "model": " whisper-large-v3 ",
            "language": "en",
            "chunk_seconds": 120,
            "parallel": 2,
        },
    )

    expected = {
        "endpoint_id": "whisper",
        "model": "whisper-large-v3",
        "language": "en",
        "chunk_seconds": 120,
        "parallel": 2,
        "timestamps": None,
    }
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["issue"] is None
    saved = body["settings"]
    assert saved["updated_at"].endswith("Z")
    assert {key: value for key, value in saved.items() if key != "updated_at"} == expected
    assert client.get("/api/stt/settings").json() == body
    stored = read_settings(clerk_user_id)
    assert stored is not None and stored.endpoint_id == "whisper" and stored.model == "whisper-large-v3"


def _settings_payload(base_updated_at, **fields):
    values = {
        "endpoint_id": "whisper",
        "model": "whisper-large-v3",
        "language": "",
        "chunk_seconds": None,
        "parallel": None,
    }
    values.update(fields)
    return {"base_updated_at": base_updated_at, **values}


def test_stale_save_conflicts_and_after_reload_keeps_both_changes(local):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    seeded = client.put("/api/stt/settings", json=_settings_payload(None, chunk_seconds=60, parallel=1))
    assert seeded.status_code == 200, seeded.text
    loaded = seeded.json()["settings"]

    page_a = client.put(
        "/api/stt/settings",
        json=_settings_payload(loaded["updated_at"], language="en", chunk_seconds=60, parallel=1),
    )
    assert page_a.status_code == 200, page_a.text
    assert page_a.json()["settings"]["language"] == "en"

    page_b = client.put(
        "/api/stt/settings",
        json=_settings_payload(loaded["updated_at"], language="", chunk_seconds=60, parallel=4),
    )
    assert page_b.status_code == 409
    current = client.get("/api/stt/settings").json()["settings"]
    assert (current["language"], current["parallel"]) == ("en", 1)

    page_b = client.put(
        "/api/stt/settings",
        json=_settings_payload(current["updated_at"], language=current["language"], chunk_seconds=60, parallel=4),
    )
    assert page_b.status_code == 200, page_b.text
    final = client.get("/api/stt/settings").json()["settings"]
    assert (final["language"], final["parallel"]) == ("en", 4)


def test_two_first_saves_from_an_empty_page_keep_the_first(local):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    assert client.get("/api/stt/settings").json()["settings"] is None

    first = client.put("/api/stt/settings", json=_settings_payload(None, language="en"))
    assert first.status_code == 200, first.text
    second = client.put("/api/stt/settings", json=_settings_payload(None, language="fr"))
    assert second.status_code == 409
    assert client.get("/api/stt/settings").json()["settings"]["language"] == "en"


def test_resending_an_applied_save_returns_200_with_the_same_version(local):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    payload = _settings_payload(None, language="en", chunk_seconds=90, parallel=2)

    first = client.put("/api/stt/settings", json=payload)
    assert first.status_code == 200, first.text
    updated_at = first.json()["settings"]["updated_at"]

    resent = client.put("/api/stt/settings", json=payload)
    assert resent.status_code == 200, resent.text
    assert resent.json()["settings"]["updated_at"] == updated_at
    assert client.get("/api/stt/settings").json()["settings"]["updated_at"] == updated_at


def test_get_reports_a_missing_key_issue(local):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id, api_key="")

    response = client.put(
        "/api/stt/settings",
        json={
            "base_updated_at": None,
            "endpoint_id": "whisper",
            "model": "whisper-large-v3",
            "language": "",
            "chunk_seconds": None,
            "parallel": None,
        },
    )

    assert response.status_code == 200
    issue = response.json()["issue"]
    assert issue["code"] == "key_missing"
    assert "not configured" in issue["message"]


@pytest.mark.parametrize(
    ("fields", "detail"),
    [
        ({"chunk_seconds": 9}, "chunk_seconds must be between 10 and 1800"),
        ({"parallel": 9}, "parallel must be between 1 and 8"),
        ({"language": "EN"}, "language must be a lowercase language code like en or zh-CN"),
        ({"model": "m" * 257}, None),
        ({"language": "en-123456"}, None),
        ({"endpoint_id": "e" * 65}, None),
        ({"endpoint_id": "agent:codex"}, "Endpoint id must use letters, numbers, dashes, or underscores"),
    ],
)
def test_put_rejects_invalid_settings_with_422(local, fields, detail):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    payload = {
        "base_updated_at": None,
        "endpoint_id": "whisper",
        "model": "whisper-large-v3",
        "language": "",
    }
    payload.update(fields)

    response = client.put("/api/stt/settings", json=payload)

    assert response.status_code == 422
    if detail is not None:
        assert response.json()["detail"] == detail
    assert read_settings(clerk_user_id) is None


def test_put_rejects_another_users_endpoint(local):
    client, username, clerk_user_id = local
    other = f"{username}_other"
    other_clerk = create_user(other)
    try:
        add_endpoint(other_clerk, endpoint_id="their-endpoint")
        response = _put_settings(
            client,
            endpoint_id="their-endpoint",
            model="whisper-large-v3",
            language="",
            chunk_seconds=None,
            parallel=None,
        )
    finally:
        _delete_endpoint(other_clerk, "their-endpoint")
        delete_user(other)

    assert response.status_code == 422
    assert "their-endpoint" in response.json()["detail"]
    assert read_settings(clerk_user_id) is None


def test_test_connection_route_probes_a_draft_without_saving_settings(local, monkeypatch):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    probe = Mock(return_value=ConnectionTestResult(True, "Connection successful", 42, "hello", "segment"))
    monkeypatch.setattr(endpoint_stt_service, "test_connection", probe)

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": "fr"},
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        "success": True,
        "message": "Connection successful",
        "latency_ms": 42,
        "text": "hello",
        "timestamps": "segment",
    }
    probe.assert_called_once_with(clerk_user_id, "whisper", "whisper-large-v3", "fr")
    assert read_settings(clerk_user_id) is None
    assert client.get("/api/stt/settings").json()["settings"] is None


@pytest.mark.parametrize(
    ("result", "expected_timestamps", "expected_text"),
    [
        ({"text": "hello there", "segments": [{"start": 0, "end": 2, "text": "hello there"}]}, "segment", "hello there"),
        ({"text": "only whole text"}, "text", "only whole text"),
        (
            {"segments": [{"start": 0.0, "end": 1.0, "text": "from segments"}]},
            "segment",
            "from segments",
        ),
    ],
)
def test_successful_connection_test_records_timestamps(
    local, monkeypatch, result, expected_timestamps, expected_text
):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    saved = _put_settings(client, endpoint_id="whisper", model="whisper-large-v3", language="en")
    assert saved.status_code == 200
    gateway = Mock(return_value=result)
    monkeypatch.setattr(endpoint_stt_service, "gateway_transcribe_audio", gateway)

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": "en"},
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["success"] is True
    assert body["text"] == expected_text
    assert body["timestamps"] == expected_timestamps
    assert read_settings(clerk_user_id).timestamps == expected_timestamps
    assert gateway.call_count == 1
    call = gateway.call_args
    assert call.args[0] == clerk_user_id
    assert call.args[1] == CONNECTION_TEST_AUDIO
    assert call.kwargs["attribution"] == CallAttribution("connection_test")
    assert call.kwargs["timeout"] == CONNECTION_TEST_TIMEOUT_SECONDS == 60.0
    assert call.kwargs["audio_seconds"] == CONNECTION_TEST_AUDIO_SECONDS == 11.088
    assert call.kwargs["endpoint_id"] == "whisper"
    assert call.kwargs["model"] == "whisper-large-v3"


def test_empty_test_transcript_fails_without_recording_timestamps(local, monkeypatch):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    assert _put_settings(client, endpoint_id="whisper", model="whisper-large-v3").status_code == 200
    monkeypatch.setattr(endpoint_stt_service, "gateway_transcribe_audio", Mock(return_value={"text": ""}))
    recorder = Mock()
    monkeypatch.setattr(endpoint_stt_service, "record_timestamps", recorder)

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": ""},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is False
    assert body["message"] == "My Whisper answered but heard no speech in the test audio. Try another model."
    assert body["timestamps"] is None
    assert body["text"] == ""
    recorder.assert_not_called()
    assert read_settings(clerk_user_id).timestamps is None


def test_test_connection_reports_key_failure_after_one_request(local, monkeypatch):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    assert _put_settings(client, endpoint_id="whisper", model="whisper-large-v3").status_code == 200
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(401, json={"error": "bad key"})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr("app.gateway.protocols.new_client", lambda *a, **k: httpx.Client(transport=transport))

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": ""},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is False
    assert body["message"].startswith("My Whisper rejected the API key (HTTP 401)")
    assert body["timestamps"] is None
    assert len(requests) == 1


def test_test_connection_reports_unreachable_after_one_request(local, monkeypatch):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    assert _put_settings(client, endpoint_id="whisper", model="whisper-large-v3").status_code == 200
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        raise httpx.ConnectError("connection refused", request=request)

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr("app.gateway.protocols.new_client", lambda *a, **k: httpx.Client(transport=transport))

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": ""},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is False
    assert body["message"].startswith("Could not reach My Whisper")
    assert len(requests) == 1


def test_test_connection_falls_back_to_text_format_once_per_level(local, monkeypatch):
    client, _, clerk_user_id = local
    add_endpoint(clerk_user_id)
    assert _put_settings(client, endpoint_id="whisper", model="whisper-large-v3").status_code == 200
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if b"verbose_json" in request.content:
            return httpx.Response(400, json={"error": "verbose_json unsupported"})
        return httpx.Response(200, json={"text": "fallback works"})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr("app.gateway.protocols.new_client", lambda *a, **k: httpx.Client(transport=transport))

    response = client.post(
        "/api/stt/settings/test",
        json={"endpoint_id": "whisper", "model": "whisper-large-v3", "language": ""},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is True
    assert body["text"] == "fallback works"
    assert body["timestamps"] == "text"
    assert len(requests) == 2
    assert read_settings(clerk_user_id).timestamps == "text"


def test_test_connection_rejects_another_users_endpoint(local):
    client, username, _ = local
    other = f"{username}_other"
    other_clerk = create_user(other)
    try:
        add_endpoint(other_clerk, endpoint_id="their-endpoint")
        response = client.post(
            "/api/stt/settings/test",
            json={"endpoint_id": "their-endpoint", "model": "whisper-large-v3", "language": ""},
        )
    finally:
        _delete_endpoint(other_clerk, "their-endpoint")
        delete_user(other)

    assert response.status_code == 422
    assert "their-endpoint" in response.json()["detail"]


@pytest.fixture
def recording_upload(local, monkeypatch):
    client, username, clerk_user_id = local
    calls = {"saved": [], "tasks": [], "dispatched": 0, "topics": 0}
    monkeypatch.setattr(upload_routes, "validate_user_model_access", lambda *_a, **_k: None)

    def fake_save(file, custom_filename, subdir, user):
        calls["saved"].append(custom_filename)
        return {
            "file_path": f"/tmp/stage/{custom_filename}",
            "original_filename": custom_filename,
            "s3_key": f"users/{user}/tasks/x/{custom_filename}",
            "s3_uploaded": True,
        }

    def fake_create(**kwargs):
        task = SimpleNamespace(id=f"task-{len(calls['tasks']) + 1}")
        calls["tasks"].append(kwargs)
        return task

    monkeypatch.setattr(upload_routes, "save_file", fake_save)
    monkeypatch.setattr(upload_routes, "cleanup_temp_file", lambda *_a, **_k: None)
    monkeypatch.setattr(upload_routes, "save_topic", lambda *_a, **_k: calls.__setitem__("topics", calls["topics"] + 1))
    monkeypatch.setattr(upload_routes.task_manager, "create_task", fake_create)
    monkeypatch.setattr(upload_routes.task_manager, "update_task_status", lambda *_a, **_k: None)
    monkeypatch.setattr(upload_routes, "_register_uploaded_sources", lambda *_a, **_k: None)

    def fake_dispatch(**_kwargs):
        calls["dispatched"] += 1

    monkeypatch.setattr(upload_routes, "dispatch_recording_task", fake_dispatch)

    def post(**fields):
        data = {"model": "unused", **fields.pop("data", {})}
        files = {"file": ("lecture.mp4", b"video", "video/mp4")}
        files.update(fields.pop("files", {}))
        return client.post("/api/file_parser/recording", data=data, files=files)

    return post, calls, clerk_user_id


def test_recording_upload_without_transcription_is_409_without_writes(recording_upload, monkeypatch):
    post, calls, clerk_user_id = recording_upload
    monkeypatch.setattr(upload_routes, "require_transcription", Mock(side_effect=upload_routes.require_transcription))

    response = post()

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == STT_NOT_READY_MESSAGE
    assert calls == {"saved": [], "tasks": [], "dispatched": 0, "topics": 0}
    with Session(engine) as session:
        assert session.exec(select(TaskJob).where(TaskJob.clerk_user_id == clerk_user_id)).first() is None


def test_recording_upload_with_subtitle_skips_transcription_gate(recording_upload, monkeypatch):
    post, calls, _ = recording_upload
    gate = Mock()
    monkeypatch.setattr(upload_routes, "require_transcription", gate)

    response = post(files={"subtitle_file": ("lecture.srt", b"1\n00:00:01,000 --> 00:00:02,000\nhi\n", "text/plain")})

    assert response.status_code == 200, response.text
    gate.assert_not_called()
    assert calls["saved"] == ["lecture.mp4", "lecture.srt"]
    assert calls["dispatched"] == 1


def test_recording_upload_with_only_screenshots_skips_transcription_gate(recording_upload, monkeypatch):
    post, calls, _ = recording_upload
    gate = Mock()
    monkeypatch.setattr(upload_routes, "require_transcription", gate)

    response = post(data={"selected_sources": "screenshot"})

    assert response.status_code == 200, response.text
    gate.assert_not_called()
    assert calls["saved"] == ["lecture.mp4"]
    assert calls["dispatched"] == 1


@pytest.fixture
def combined_upload(local, monkeypatch):
    client, username, clerk_user_id = local
    calls = {"saved": [], "tasks": [], "dispatched": 0, "topics": 0}
    monkeypatch.setattr(combined_routes, "validate_user_model_access", lambda *_a, **_k: None)
    monkeypatch.setattr(combined_routes, "_create_pdf_manifest", lambda *_a, **_k: None)

    def fake_save(file, custom_filename, subdir, user):
        calls["saved"].append(custom_filename)
        return {
            "file_path": f"/tmp/stage/{custom_filename}",
            "original_filename": custom_filename,
            "s3_key": f"users/{user}/tasks/x/{custom_filename}",
            "s3_uploaded": True,
        }

    def fake_create(**kwargs):
        task = SimpleNamespace(id=f"task-{len(calls['tasks']) + 1}")
        calls["tasks"].append(kwargs)
        return task

    monkeypatch.setattr(combined_routes, "save_file", fake_save)
    monkeypatch.setattr(combined_routes, "cleanup_temp_file", lambda *_a, **_k: None)
    monkeypatch.setattr(
        combined_routes, "save_topic", lambda *_a, **_k: calls.__setitem__("topics", calls["topics"] + 1)
    )
    monkeypatch.setattr(combined_routes.task_manager, "create_task", fake_create)
    monkeypatch.setattr(combined_routes.task_manager, "update_task_status", lambda *_a, **_k: None)
    monkeypatch.setattr(combined_routes, "_register_uploaded_sources", lambda *_a, **_k: None)

    def fake_dispatch(**_kwargs):
        calls["dispatched"] += 1

    monkeypatch.setattr(combined_routes, "dispatch_combined_workflow", fake_dispatch)

    def post(**fields):
        data = {"model": "unused", **fields.pop("data", {})}
        files = {
            "slides_files": ("slides.pdf", b"%PDF", "application/pdf"),
            "recording_file": ("lecture.mp4", b"video", "video/mp4"),
        }
        files.update(fields.pop("files", {}))
        return client.post("/api/file_parser/slides-and-recording", data=data, files=files)

    return post, calls, clerk_user_id


def test_combined_upload_without_transcription_is_409_without_writes(combined_upload, monkeypatch):
    post, calls, clerk_user_id = combined_upload
    monkeypatch.setattr(
        combined_routes, "require_transcription", Mock(side_effect=combined_routes.require_transcription)
    )

    response = post()

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == STT_NOT_READY_MESSAGE
    assert calls == {"saved": [], "tasks": [], "dispatched": 0, "topics": 0}
    with Session(engine) as session:
        assert session.exec(select(TaskJob).where(TaskJob.clerk_user_id == clerk_user_id)).first() is None


def test_combined_upload_with_subtitle_skips_transcription_gate(combined_upload, monkeypatch):
    post, calls, _ = combined_upload
    gate = Mock()
    monkeypatch.setattr(combined_routes, "require_transcription", gate)

    response = post(
        files={"subtitle_file": ("lecture.srt", b"1\n00:00:01,000 --> 00:00:02,000\nhi\n", "text/plain")}
    )

    assert response.status_code == 200, response.text
    gate.assert_not_called()
    assert calls["saved"] == ["slides.pdf", "lecture.mp4", "lecture.srt"]
    assert calls["dispatched"] == 1


def test_combined_upload_with_only_screenshots_skips_transcription_gate(combined_upload, monkeypatch):
    post, calls, _ = combined_upload
    gate = Mock()
    monkeypatch.setattr(combined_routes, "require_transcription", gate)

    response = post(data={"selected_sources": "screenshot"})

    assert response.status_code == 200, response.text
    gate.assert_not_called()
    assert calls["saved"] == ["slides.pdf", "lecture.mp4"]
    assert calls["dispatched"] == 1


def _regenerate_folder(tmp_path):
    folder = tmp_path / "regen-task"
    folder.mkdir()
    (folder / "note.md").write_text("# Note\n\nbody", encoding="utf-8")
    (folder / "recording.mp4").write_bytes(b"video")
    (folder / "transcription.vtt").write_text("WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n", encoding="utf-8")
    return folder


def _regenerate_plan(catalog, regenerate_ids):
    steps = []
    for step in catalog["steps"]:
        action = "regenerate" if step["id"] in regenerate_ids else "keep"
        if action == "keep" and not step.get("can_keep", True):
            action = "regenerate"
        choice = {"id": step["id"], "action": action}
        if action == "regenerate" and step["model_purpose"] == "lecture_parsing":
            choice |= {"provider": "parser", "model": "parser-model"}
        steps.append(choice)
    return json.dumps({"steps": steps})


@pytest.fixture
def regenerate_client(local, tmp_path, monkeypatch):
    client, username, clerk_user_id = local
    folder = _regenerate_folder(tmp_path)
    add_endpoint(clerk_user_id, "parser", default_model="parser-model", model_ids=["parser-model"])
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", lambda *_: str(folder))
    return client, folder, username, clerk_user_id


def test_regenerate_transcript_without_transcription_is_409_before_task(regenerate_client, monkeypatch):
    client, folder, _, _ = regenerate_client
    catalog = client.get("/api/file_parser/notes/regen-task/regenerate").json()
    before = {path: path.read_bytes() for path in folder.rglob("*") if path.is_file()}
    create = Mock(side_effect=AssertionError("task created"))
    monkeypatch.setattr(note_routes.task_manager, "create_task", create)

    response = client.post(
        "/api/file_parser/generate-note-stream/notes/regen-task/regenerate",
        data={"plan": _regenerate_plan(catalog, {"transcript"})},
    )

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == STT_NOT_READY_MESSAGE
    create.assert_not_called()
    assert {path: path.read_bytes() for path in folder.rglob("*") if path.is_file()} == before


def test_regenerate_transcript_with_subtitle_skips_transcription_gate(regenerate_client, monkeypatch):
    client, folder, _, _ = regenerate_client
    (folder / "lecture.srt").write_text("1\n00:00:00,000 --> 00:00:02,000\nhello\n", encoding="utf-8")
    catalog = client.get("/api/file_parser/notes/regen-task/regenerate").json()
    gate = Mock()
    monkeypatch.setattr(note_routes, "require_transcription", gate)
    monkeypatch.setattr(note_routes, "_on_regeneration_started", lambda *_: (True, None))

    def fake_stream(**_kwargs):
        yield 'data: {"type": "done"}\n\n'

    monkeypatch.setattr(note_routes, "generate_stepwise_note_stream_sse", fake_stream)

    response = client.post(
        "/api/file_parser/generate-note-stream/notes/regen-task/regenerate",
        data={"plan": _regenerate_plan(catalog, {"transcript"})},
    )

    assert response.status_code == 200, response.text
    assert '"type": "done"' in response.text
    gate.assert_not_called()


def test_regenerate_keeping_transcript_does_not_require_transcription(regenerate_client, monkeypatch):
    client, folder, _, _ = regenerate_client
    catalog = client.get("/api/file_parser/notes/regen-task/regenerate").json()
    gate = Mock()
    monkeypatch.setattr(note_routes, "require_transcription", gate)
    monkeypatch.setattr(note_routes, "_on_regeneration_started", lambda *_: (True, None))
    monkeypatch.setattr(note_routes, "resolve_endpoint_for_dispatch", lambda *_a, **_k: "openrouter")

    def fake_stream(**_kwargs):
        yield 'data: {"type": "done"}\n\n'

    monkeypatch.setattr(note_routes, "generate_stepwise_note_stream_sse", fake_stream)

    response = client.post(
        "/api/file_parser/generate-note-stream/notes/regen-task/regenerate",
        data={"plan": _regenerate_plan(catalog, set()), "model": "gpt-4o-mini"},
    )

    assert response.status_code == 200, response.text
    gate.assert_not_called()


def test_note_content_reports_transcript_coarse_seconds(local, tmp_path, monkeypatch):
    client, _, _ = local
    folder = tmp_path / "note-precision"
    folder.mkdir()
    (folder / "note.md").write_text("# Note\n", encoding="utf-8")
    (folder / ".note_version").write_text("1", encoding="utf-8")
    (folder / "transcript.input.json").write_text(json.dumps({"coarse_seconds": 60}), encoding="utf-8")
    monkeypatch.setattr("app.notes.note_helpers._use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr("app.notes.note_helpers.resolve_user_task_folder", lambda *_: str(folder))
    monkeypatch.setattr("app.notes.crud_routes.resolve_user_task_folder", lambda *_: str(folder))

    response = client.get("/api/html_notes/task/note-precision/content")

    assert response.status_code == 200, response.text
    assert response.json()["transcript_coarse_seconds"] == 60


@pytest.mark.parametrize(
    ("meta", "expected"),
    [
        ({"coarse_seconds": 60}, 60),
        ({"coarse_seconds": 0}, None),
        ({"coarse_seconds": -5}, None),
        ({"coarse_seconds": True}, None),
        ({"coarse_seconds": "60"}, None),
        ({"coarse_seconds": None}, None),
        ({}, None),
        ({"coarse_seconds": 60.5}, None),
    ],
)
def test_load_transcript_precision_reads_positive_integer_only(tmp_path, monkeypatch, meta, expected):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    folder = tmp_path / "note"
    folder.mkdir()
    (folder / "transcript.input.json").write_text(json.dumps(meta), encoding="utf-8")

    assert note_helpers.load_transcript_precision(str(folder)) == expected


def test_load_transcript_precision_handles_missing_corrupt_and_read_failure(tmp_path, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    folder = tmp_path / "note"
    folder.mkdir()
    assert note_helpers.load_transcript_precision(str(folder)) is None

    (folder / "transcript.input.json").write_text("{not json", encoding="utf-8")
    warning = Mock()
    monkeypatch.setattr(note_helpers.logger, "warning", warning)
    assert note_helpers.load_transcript_precision(str(folder)) is None
    warning.assert_called_once()

    warning.reset_mock()
    monkeypatch.setattr(UniversalFileHandler, "read_file", Mock(side_effect=RuntimeError("offline")))
    assert note_helpers.load_transcript_precision(str(folder)) is None
    assert warning.call_args.kwargs["exc_info"] is True


def test_recording_upload_snapshots_the_transcription_choice(recording_upload, local, monkeypatch):
    post, _calls, clerk_user_id = recording_upload
    client, _, _ = local
    add_endpoint(clerk_user_id)
    saved = _put_settings(
        client,
        endpoint_id="whisper",
        model="whisper-large-v3",
        language="en",
        chunk_seconds=45,
        parallel=2,
    )
    assert saved.status_code == 200
    dispatched: dict = {}
    monkeypatch.setattr(upload_routes, "dispatch_recording_task", lambda **kwargs: dispatched.update(kwargs))

    response = post()

    assert response.status_code == 200, response.text
    assert dispatched["spec"].transcription.to_dict() == {
        "endpoint_id": "whisper",
        "model": "whisper-large-v3",
        "language": "en",
        "chunk_seconds": 45,
        "parallel": 2,
    }


def test_recording_retry_refreshes_the_snapshot_and_rejects_when_not_ready(local, monkeypatch):
    client, username, clerk_user_id = local
    add_endpoint(clerk_user_id, endpoint_id="first", default_model="first-model")
    add_endpoint(clerk_user_id, endpoint_id="second", default_model="second-model")
    assert _put_settings(
        client,
        endpoint_id="first",
        model="first-model",
        language="en",
        chunk_seconds=30,
        parallel=1,
    ).status_code == 200
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model="unused",
        original_filename="lecture.mp3",
        clerk_user_id=clerk_user_id,
        short_id="retry-snapshot",
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.FAILED,
        error_message="boom",
        result={
            "workflow": {
                "task_folder": "retry-snapshot",
                "recording": {"sources": ["transcript"]},
            },
            "inputs": {"file_key": f"users/{username}/tasks/retry-snapshot/lecture.mp3"},
        },
    )
    dispatched: list[dict] = []
    monkeypatch.setattr(task_routes, "dispatch_recording_task", lambda **kwargs: dispatched.append(kwargs))
    monkeypatch.setattr(task_routes, "stop_dispatched_task", lambda *_a, **_k: None)

    first = client.post(f"/api/file_parser/task/{task.id}/retry", data={"model": "unused"})
    assert first.status_code == 200, first.text
    assert dispatched[-1]["spec"].transcription.to_dict()["endpoint_id"] == "first"
    stored = task_manager.get_task(task.id)
    assert stored.result["workflow"]["recording"]["transcription"]["endpoint_id"] == "first"

    assert _put_settings(
        client,
        endpoint_id="second",
        model="second-model",
        language="en",
        chunk_seconds=30,
        parallel=1,
    ).status_code == 200
    task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message="boom")
    second = client.post(f"/api/file_parser/task/{task.id}/retry", data={"model": "unused"})
    assert second.status_code == 200, second.text
    assert dispatched[-1]["spec"].transcription.to_dict()["endpoint_id"] == "second"

    task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message="boom")
    _delete_endpoint(clerk_user_id, "second")
    with Session(engine) as session:
        row = session.get(TranscriptionSettingsRow, clerk_user_id)
        assert row is not None
        session.delete(row)
        session.commit()
    refused = client.post(f"/api/file_parser/task/{task.id}/retry", data={"model": "unused"})
    assert refused.status_code == 409
    assert refused.json()["detail"] == STT_NOT_READY_MESSAGE
    assert task_manager.get_task(task.id).status == TaskStatus.FAILED


def test_regenerate_records_the_transcription_snapshot_on_its_task(regenerate_client, monkeypatch):
    client, _folder, _username, clerk_user_id = regenerate_client
    add_endpoint(clerk_user_id)
    assert _put_settings(
        client,
        endpoint_id="whisper",
        model="whisper-large-v3",
        language="en",
        chunk_seconds=30,
        parallel=1,
    ).status_code == 200
    catalog = client.get("/api/file_parser/notes/regen-task/regenerate").json()
    captured: dict = {}

    def fake_stream(**kwargs):
        captured.update(kwargs)
        yield 'data: {"type": "done"}\n\n'

    monkeypatch.setattr(note_routes, "generate_stepwise_note_stream_sse", fake_stream)
    monkeypatch.setattr(note_routes, "_on_regeneration_started", lambda *_: (True, None))

    response = client.post(
        "/api/file_parser/generate-note-stream/notes/regen-task/regenerate",
        data={"plan": _regenerate_plan(catalog, {"transcript"})},
    )

    assert response.status_code == 200, response.text
    expected = {
        "endpoint_id": "whisper",
        "model": "whisper-large-v3",
        "language": "en",
        "chunk_seconds": 30,
        "parallel": 1,
    }
    assert captured["context"].recording.spec.transcription.to_dict() == expected
    task = task_manager.get_task(response.headers["X-Task-Id"])
    assert task.result["regenerate"]["transcription"] == expected
