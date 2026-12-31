"""Adding a recording to an existing note and the upload checks before a task starts."""

from __future__ import annotations

import json
import re

import httpx
import pytest

from app.core.config import settings
from app.document_parsing import upload_routes
from app.document_parsing.source_files import SLIDES_NEED_PDF, SUBTITLE_UNREADABLE
from app.document_parsing.task_service import TaskType, task_manager
from app.notes import source_materials
from app.notes.source_materials_state import SOURCE_MATERIALS_FILE
from app.shared.path_helper import build_s3_key
from tests.notes.test_source_materials import harness as harness
from tests.notes.test_source_materials import scratch_database as scratch_database


@pytest.fixture(autouse=True)
def dispatched(monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(settings, "S3_PRESIGN_ENDPOINT_URL", settings.S3_ENDPOINT_URL)
    monkeypatch.setattr(upload_routes, "check_negative_balance", lambda *args, **kwargs: None)
    monkeypatch.setattr(upload_routes, "_upload_providers", lambda *args, **kwargs: ("builtin", "", None, "", ""))
    monkeypatch.setattr(
        upload_routes, "dispatch_recording_task", lambda **kwargs: calls.append({"recording": kwargs})
    )
    monkeypatch.setattr(
        upload_routes, "dispatch_slides_task", lambda **kwargs: calls.append({"slides": kwargs})
    )
    return calls


def _seed_audio_note(harness, body: bytes = b"original-audio") -> tuple[str, str]:
    user = harness.alice
    harness.put_note(user, "lecture")
    media_key = harness.put_file(user, "lecture", "lecture.mp3", body)
    task_row_id = harness.add_input_task(user, "lecture", {"file_key": media_key}, task_type=TaskType.RECORDING)
    return media_key, task_row_id


def _presign_material_addition(harness, filename: str, body: bytes, content_type: str) -> tuple[str, str]:
    response = harness.client.post(
        "/api/file_parser/upload/presign/material-addition",
        headers={"x-test-user": harness.alice},
        json={
            "task_folder": "lecture",
            "filename": filename,
            "file_size": len(body),
            "content_type": content_type,
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    prefix = f"users/{harness.alice}/tasks/lecture/.staging/materials/added/"
    assert payload["s3_key"].startswith(prefix)
    token, staged_name = payload["s3_key"][len(prefix) :].split("/")
    assert re.fullmatch(r"[0-9a-f]{32}", token)
    assert staged_name == filename
    return payload["s3_key"], payload["presigned_url"]


def _upload_presigned(harness, caplog, staging_key: str, url: str, body: bytes, content_type: str) -> None:
    caplog.set_level("WARNING", logger="httpx")
    uploaded = httpx.put(url, content=body, headers={"Content-Type": content_type})
    assert uploaded.status_code == 200
    confirmed = harness.client.post(
        "/api/file_parser/upload/confirm",
        headers={"x-test-user": harness.alice},
        json={"s3_key": staging_key},
    )
    assert confirmed.status_code == 200, confirmed.text


@pytest.mark.parametrize("mode", ["presigned", "inline"])
def test_adding_a_recording_keeps_the_original_and_lists_both(
    harness, caplog, dispatched, mode
):
    user = harness.alice
    original_key, original_task = _seed_audio_note(harness)
    assert harness.materials(user, "lecture")
    new_bytes = b"new-audio"
    staging_key = None
    if mode == "presigned":
        staging_key, url = _presign_material_addition(harness, "lecture.mp3", new_bytes, "audio/mpeg")
        _upload_presigned(harness, caplog, staging_key, url, new_bytes, "audio/mpeg")
        response = harness.client.post(
            "/api/file_parser/recording",
            headers={"x-test-user": user},
            data={
                "uploaded_s3_key": staging_key,
                "uploaded_filename": "lecture.mp3",
                "model": "test-model",
                "task_folder": "lecture",
            },
        )
    else:
        response = harness.client.post(
            "/api/file_parser/recording",
            headers={"x-test-user": user},
            data={"model": "test-model", "task_folder": "lecture"},
            files={"file": ("lecture.mp3", new_bytes, "audio/mpeg")},
        )
    assert response.status_code == 200, response.text

    new_key = build_s3_key(user, "lecture", "lecture (2).mp3")
    assert harness.read_file(user, "lecture", "lecture.mp3") == b"original-audio"
    assert harness.read_file(user, "lecture", "lecture (2).mp3") == new_bytes
    assert harness.task_inputs(original_task)["file_key"] == original_key
    assert harness.task_inputs(response.json()["task_id"])["file_key"] == new_key
    added_task = task_manager.get_task(response.json()["task_id"])
    assert added_task is not None
    assert (added_task.result or {}).get("workflow", {}).get("enriches_note") is True
    assert dispatched[-1]["recording"]["file_key"] == new_key
    assert dispatched[-1]["recording"]["original_filename"] == "lecture (2).mp3"

    listed = harness.materials(user, "lecture")
    assert {(item["name"], item["role"]) for item in listed} == {
        ("lecture.mp3", "media"),
        ("lecture (2).mp3", "media"),
    }
    assert [item["name"] for item in listed].count("lecture (2).mp3") == 1
    state = harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE)
    assert state is not None
    entries = {item["relative_path"]: item for item in json.loads(state)["materials"]}
    assert entries["lecture (2).mp3"]["original_name"] == "lecture (2).mp3"
    if staging_key:
        assert not harness.object_exists(staging_key)


def test_adding_a_recording_reports_a_state_write_failure_without_changing_anything(
    harness, monkeypatch, dispatched
):
    user = harness.alice
    _seed_audio_note(harness)
    assert harness.materials(user, "lecture")
    before_state = harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE)
    assert before_state is not None
    monkeypatch.setattr(source_materials, "_save_material_state", lambda *args, **kwargs: False)

    response = harness.client.post(
        "/api/file_parser/recording",
        headers={"x-test-user": user},
        data={"model": "test-model", "task_folder": "lecture"},
        files={"file": ("lecture.mp3", b"new-audio", "audio/mpeg")},
    )

    assert response.status_code == 503, response.text
    assert harness.read_file(user, "lecture", "lecture.mp3") == b"original-audio"
    assert harness.read_file(user, "lecture", SOURCE_MATERIALS_FILE) == before_state
    assert not harness.file_exists(user, "lecture", "lecture (2).mp3")
    assert not harness.read_file(user, "lecture", "lecture (2).mp3")


@pytest.mark.parametrize("subtitle", [b"\xff\xff", b""], ids=["unreadable", "empty"])
def test_recording_rejects_an_unreadable_subtitle_before_creating_a_task(harness, dispatched, subtitle):
    user = harness.alice
    before = set(task_manager.get_all_tasks(user))

    response = harness.client.post(
        "/api/file_parser/recording",
        headers={"x-test-user": user},
        data={"model": "test-model", "task_folder": "lecture"},
        files={
            "file": ("lecture.mp3", b"audio", "audio/mpeg"),
            "subtitle_file": ("bad.srt", subtitle, "text/plain"),
        },
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == SUBTITLE_UNREADABLE
    assert set(task_manager.get_all_tasks(user)) == before


def test_slides_rejects_a_pptx_before_creating_a_task(harness, dispatched):
    user = harness.alice
    before = set(task_manager.get_all_tasks(user))

    response = harness.client.post(
        "/api/file_parser/slides",
        headers={"x-test-user": user},
        data={"model": "test-model", "task_folder": "lecture"},
        files={"files": ("deck.pptx", b"pptx", "application/octet-stream")},
    )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == SLIDES_NEED_PDF
    assert set(task_manager.get_all_tasks(user)) == before


@pytest.mark.parametrize("mode", ["inline-duplicate-name", "presigned-duplicate-key"])
def test_slides_rejects_two_files_with_the_same_name_before_creating_a_task(harness, dispatched, mode):
    user = harness.alice
    before = set(task_manager.get_all_tasks(user))
    detail = "Two slide files have the same name. Rename one of them, then upload again."

    if mode == "inline-duplicate-name":
        response = harness.client.post(
            "/api/file_parser/slides",
            headers={"x-test-user": user},
            data={"model": "test-model", "task_folder": "lecture"},
            files=[
                ("files", ("slides.pdf", b"%PDF-1", "application/pdf")),
                ("files", ("Slides.pdf", b"%PDF-2", "application/pdf")),
            ],
        )
    else:
        key = build_s3_key(user, "lecture", "slides.pdf")
        response = harness.client.post(
            "/api/file_parser/slides",
            headers={"x-test-user": user},
            files=[
                ("model", (None, "test-model")),
                ("task_folder", (None, "lecture")),
                ("uploaded_s3_keys", (None, key)),
                ("uploaded_s3_keys", (None, key)),
                ("uploaded_filenames", (None, "a.pdf")),
                ("uploaded_filenames", (None, "b.pdf")),
            ],
        )

    assert response.status_code == 400, response.text
    assert response.json()["detail"] == detail
    assert set(task_manager.get_all_tasks(user)) == before
