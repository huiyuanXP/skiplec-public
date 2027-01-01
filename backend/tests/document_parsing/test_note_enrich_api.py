"""POST /api/file_parser/notes/{task_folder}/enrich: preconditions, tenant isolation and job dispatch."""

import hashlib
import json
import os
import shutil
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.shared.user_paths import resolve_user_task_folder

VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nhello class\n"


def _url(folder: str) -> str:
    return f"/api/file_parser/notes/{folder}/enrich"


@pytest.fixture
def make_task():
    created: list[str] = []

    def _make(username: str, folder: str, *, transcript: bool = True) -> str:
        path = resolve_user_task_folder(username, folder)
        os.makedirs(path, exist_ok=True)
        created.append(path)
        with open(os.path.join(path, "Lecture-4.md"), "w", encoding="utf-8") as f:
            f.write("# Lecture 4\n\n## A\n\nbody\n")
        if transcript:
            with open(os.path.join(path, "transcription.vtt"), "w", encoding="utf-8") as f:
                f.write(VTT)
        return path

    yield _make
    for path in created:
        shutil.rmtree(path, ignore_errors=True)


def test_enrich_without_transcript_is_409(authenticated_client_with_user, make_task):
    client, username = authenticated_client_with_user
    make_task(username, "26-11-01-10-00-aaaaaa", transcript=False)

    with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
        response = client.post(_url("26-11-01-10-00-aaaaaa"), data={"model": "gpt-6-luna"})

    assert response.status_code == 409
    assert response.json()["detail"] == (
        "This note has no recording transcript yet. Attach a recording to the task and wait for it "
        "to finish processing, then enrich the note."
    )
    dispatch.assert_not_called()


def test_enrich_dispatches_a_note_enrichment_job(authenticated_client_with_user, make_task):
    client, username = authenticated_client_with_user
    make_task(username, "26-11-01-10-00-bbbbbb")

    with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
        response = client.post(
            _url("26-11-01-10-00-bbbbbb"), data={"model": "gpt-6-luna", "language": "中文", "recording_task_id": "rec-1"}
        )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "pending" and body["task_folder"] == "26-11-01-10-00-bbbbbb"
    dispatch.assert_called_once_with(task_id=body["task_id"])
    task = task_manager.get_task(body["task_id"])
    assert task.type == TaskType.NOTE_ENRICHMENT and task.short_id == "26-11-01-10-00-bbbbbb"
    workflow = task.result["workflow"]
    assert workflow["task_folder"] == "26-11-01-10-00-bbbbbb"
    assert (workflow["model"], workflow["language"], workflow["recording_task_id"]) == ("gpt-6-luna", "中文", "rec-1")


def test_enrich_of_another_users_task_is_404(authenticated_client_with_user, make_task):
    client, _username = authenticated_client_with_user
    make_task("someone_else_enrich", "26-11-01-10-00-cccccc")

    with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
        response = client.post(_url("26-11-01-10-00-cccccc"), data={"model": "gpt-6-luna"})

    assert response.status_code == 404
    dispatch.assert_not_called()


def test_enrich_rejects_path_traversal(authenticated_client_with_user):
    client, _username = authenticated_client_with_user
    response = client.post(_url("..%2F..%2Fetc"), data={"model": "gpt-6-luna"})
    assert response.status_code in (400, 404)


def test_enrich_rejects_a_task_with_only_the_generated_image_sidecar(authenticated_client_with_user, make_task):
    client, username = authenticated_client_with_user
    path = make_task(username, "26-11-01-10-00-eeeeee")
    os.remove(os.path.join(path, "Lecture-4.md"))
    with open(os.path.join(path, "note_with_images.md"), "w", encoding="utf-8") as f:
        f.write("# Sidecar\n")

    with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
        response = client.post(_url("26-11-01-10-00-eeeeee"), data={"model": "gpt-6-luna"})

    assert response.status_code == 404
    assert "no note" in response.json()["detail"].lower()
    dispatch.assert_not_called()


def test_enrich_again_with_the_same_recording_needs_force(authenticated_client_with_user, make_task):
    client, username = authenticated_client_with_user
    path = make_task(username, "26-11-01-10-00-dddddd")
    os.makedirs(os.path.join(path, "note_parts"), exist_ok=True)
    with open(os.path.join(path, "note_parts", "enrich.json"), "w", encoding="utf-8") as f:
        json.dump({"status": "completed", "transcript_sha256": hashlib.sha256(VTT.encode()).hexdigest()}, f)

    with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
        again = client.post(_url("26-11-01-10-00-dddddd"), data={"model": "gpt-6-luna"})
        forced = client.post(_url("26-11-01-10-00-dddddd"), data={"model": "gpt-6-luna", "force": "true"})

    assert again.status_code == 409
    assert again.json()["detail"] == "This note was already enriched with this recording. Enrich again with force=true."
    assert forced.status_code == 200
    dispatch.assert_called_once()


def test_a_recording_the_note_already_used_does_not_wait_for_enrichment(authenticated_client_with_user, make_task):
    client, username = authenticated_client_with_user
    folder = "26-11-01-10-00-abcabc"
    path = make_task(username, folder)
    os.makedirs(os.path.join(path, "note_parts"), exist_ok=True)
    recording = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model="gpt-6-luna",
        original_filename="short.mp3",
        clerk_user_id=f"clerk_{username}",
        short_id=folder,
        result={"workflow": {"task_folder": folder, "enriches_note": True}},
    )
    task_manager.update_task_status(recording.id, TaskStatus.COMPLETED)

    def waiting(used_transcript: str) -> list[str]:
        with open(os.path.join(path, "note_parts", "enrich.json"), "w", encoding="utf-8") as f:
            sha = hashlib.sha256(used_transcript.encode()).hexdigest()
            json.dump({"status": "completed", "transcript_sha256": sha}, f)
        with patch(
            "app.document_parsing.unfinished_folders.task_folder_inventory",
            return_value={folder: {"Lecture-4.md", "transcription.vtt"}},
        ):
            response = client.get("/api/file_parser/tasks/unfinished-folders")
        assert response.status_code == 200, response.text
        return [
            item["pending_enrichment"]["recording_task_id"]
            for item in response.json()["folders"]
            if item["task_folder"] == folder
        ]

    try:
        assert waiting("another recording") == [recording.id]
        assert waiting(VTT) == []
    finally:
        with Session(engine) as session:
            session.delete(session.get(TaskJob, recording.id))
            session.commit()


def test_transcript_only_recording_skips_the_parse_model_check(authenticated_client):
    """The parse model only analyses screenshots, so attaching audio for enrichment accepts the note model."""
    transcript_only = authenticated_client.post(
        "/api/file_parser/recording", data={"model": "unlisted-model", "selected_sources": "transcript"}
    )
    with_screenshots = authenticated_client.post(
        "/api/file_parser/recording", data={"model": "unlisted-model", "selected_sources": "transcript,screenshot"}
    )

    assert transcript_only.status_code == 400  # past the model check: no file was sent
    assert with_screenshots.status_code == 403


def test_an_unreadable_previous_run_answers_503_instead_of_enriching_again(
    authenticated_client_with_user, make_task, failing_storage
):
    client, username = authenticated_client_with_user
    make_task(username, "26-11-01-10-00-ffffff")

    with (
        patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch,
        failing_storage("GetObject", "26-11-01-10-00-ffffff/note_parts/enrich.json"),
    ):
        response = client.post(_url("26-11-01-10-00-ffffff"), data={"model": "gpt-6-luna"})

    assert response.status_code == 503, response.text
    dispatch.assert_not_called()


@pytest.mark.parametrize(
    "age",
    [timedelta(seconds=90), timedelta(hours=25)],
    ids=["just-lost", "outside-the-recovery-window"],
)
def test_enrich_starts_after_a_lost_enrichment_times_out(
    authenticated_client_with_user, make_task, monkeypatch, age
):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    client, username = authenticated_client_with_user
    folder = f"26-11-01-10-00-{int(age.total_seconds()):06d}"
    make_task(username, folder)
    task = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT,
        model="gpt-6-luna",
        original_filename=f"Note enrichment for {folder}",
        clerk_user_id=f"clerk_{username}",
        short_id=folder,
        result={
            "workflow": {"task_folder": folder, "model": "gpt-6-luna"},
            "execution": {"backend": "celery", "run_id": "lost-enrichment"},
        },
    )
    task_manager.update_task_status(task.id, TaskStatus.PROCESSING)
    when = datetime.now(UTC) - age
    with Session(engine) as session:
        row = session.get(TaskJob, task.id)
        assert row is not None
        row.created_at = when.replace(tzinfo=None)
        row.updated_at = when.replace(tzinfo=None)
        session.add(row)
        session.commit()
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(run_liveness, "_postgres_started_at", lambda: datetime.now(UTC) - timedelta(hours=1))
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    created: list[str] = []
    try:
        with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
            response = client.post(_url(folder), data={"model": "gpt-6-luna"})

        assert response.status_code == 200, response.text
        new_task_id = response.json()["task_id"]
        created.append(new_task_id)
        dispatch.assert_called_once_with(task_id=new_task_id)
        assert new_task_id != task.id
        lost = task_manager.get_task(task.id)
        assert lost.status == TaskStatus.TIMED_OUT
        assert lost.error_message == run_liveness.LOST_RUN_MESSAGE
    finally:
        with Session(engine) as session:
            for task_id in [task.id, *created]:
                row = session.get(TaskJob, task_id)
                if row is not None:
                    session.delete(row)
            session.commit()


@pytest.mark.usefixtures("self_hosted_edition")
def test_enrich_without_a_usable_model_is_422_and_creates_no_task(
    authenticated_client_with_user, monkeypatch
):
    import uuid
    from pathlib import Path

    from app.auth.local_mode import ensure_local_user
    from app.llm import endpoint_config_service

    client, _ = authenticated_client_with_user
    user = ensure_local_user()
    folder = f"26-11-01-10-00-{uuid.uuid4().hex[:6]}"
    path = Path(resolve_user_task_folder(user.username, folder))
    path.mkdir(parents=True, exist_ok=True)
    (path / "note.md").write_text("# Note\n\nBody\n", encoding="utf-8")
    (path / "transcription.vtt").write_text(VTT, encoding="utf-8")
    monkeypatch.setattr(endpoint_config_service, "list_endpoint_configs", lambda *_: [])
    before = set(task_manager.get_all_tasks(user.clerk_user_id))
    try:
        with patch("app.note_generation.enrichment.operations.dispatch_note_enrichment") as dispatch:
            response = client.post(_url(folder))
        assert response.status_code == 422, response.text
        assert response.json()["detail"]["code"] == "model_not_configured"
        assert set(task_manager.get_all_tasks(user.clerk_user_id)) == before
        dispatch.assert_not_called()
    finally:
        shutil.rmtree(path, ignore_errors=True)
