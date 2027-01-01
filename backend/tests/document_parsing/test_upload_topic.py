"""The note topic through the HTTP routes: stored by the uploads, read by HTML note generation.

Runs on the same faked boundaries as the recording flows (object storage, dispatch transport).
"""

import io
import json
import os
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import Course, NoteFolder, TaskJob
from app.document_parsing import execution, note_routes, upload_routes
from app.document_parsing.task_service import TaskStatus, task_manager
from app.learning.knowledge_backend import get_suggestion_store
from app.learning.suggestion_store import SuggestionStore
from app.note_generation import poml_note_generator
from app.note_generation.topic import TOPIC_FILE, save_topic
from app.notes import routes as notes_routes
from app.notes import search_index, share_helpers
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.document_parsing.test_recording_flow import api, assert_completed, backend, boundaries, run_dispatched

__all__ = ["api", "backend", "boundaries"]

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

ROUTES = ("slides", "recording", "slides-and-recording")
# Topic and placement handling is the same whichever backend runs the parse.
one_backend = pytest.mark.parametrize("backend", ["celery"], indirect=True)


@pytest.fixture(autouse=True)
def no_pdf_manifest(monkeypatch):
    """The PDF citation copy talks to the raw S3 client, which the fake store has no part in."""
    monkeypatch.setattr(upload_routes, "_create_pdf_manifest", lambda *_a, **_k: None)


def _post(client, boundaries, route: str, **data):
    slides = ("slides.pdf", io.BytesIO(b"%PDF"), "application/pdf")
    recording = ("lecture.mp4", io.BytesIO(b"video"), "video/mp4")
    files = {
        "slides": {"files": slides},
        "recording": {"file": recording},
        "slides-and-recording": {"slides_files": slides, "recording_file": recording},
    }[route]
    response = client.post(f"/api/file_parser/{route}", data={"model": "gpt-6-luna", **data}, files=files)
    body = response.json()
    boundaries.task_ids.extend(value for key, value in body.items() if key.endswith("task_id"))
    return response


def _stored_topics(boundaries) -> dict[str, str]:
    return {
        key: json.loads(data)["topic"]
        for key, data in boundaries.store.objects.items()
        if key.endswith(TOPIC_FILE)
    }


@one_backend
@pytest.mark.parametrize("route", ROUTES)
def test_the_topic_is_stored_normalized_at_the_task_root(api, boundaries, backend, route):
    response = _post(api, boundaries, route, topic="  graph\n\n search " + "x" * 300)

    assert response.status_code == 200, response.text
    folder = response.json()["task_folder"]
    expected = ("graph search " + "x" * 300)[:200]
    assert _stored_topics(boundaries) == {f"users/{boundaries.username}/tasks/{folder}/{TOPIC_FILE}": expected}
    assert boundaries.sent


@one_backend
@pytest.mark.parametrize(
    ("route", "data"),
    [("slides", {"topic": " \n "}), ("recording", {}), ("slides-and-recording", {"topic": ""})],
    ids=["slides-blank", "recording-omitted", "combined-empty"],
)
def test_a_request_without_a_topic_writes_no_topic_file(api, boundaries, backend, route, data):
    response = _post(api, boundaries, route, **data)

    assert response.status_code == 200, response.text
    assert _stored_topics(boundaries) == {}


@one_backend
def test_slides_and_recording_requests_sharing_a_folder_store_one_topic(api, boundaries, backend):
    folder = "25-01-01-00-00-abc123"

    for route in ("slides", "recording"):
        response = _post(api, boundaries, route, topic="graph search", task_folder=folder)
        assert response.status_code == 200, response.text

    assert _stored_topics(boundaries) == {
        f"users/{boundaries.username}/tasks/{folder}/{TOPIC_FILE}": "graph search"
    }


@pytest.mark.parametrize("route", ROUTES)
def test_a_failed_topic_write_leaves_nothing_a_retry_could_dispatch(api, boundaries, backend, monkeypatch, route):
    upload = boundaries.store.upload_file
    monkeypatch.setattr(
        boundaries.store,
        "upload_file",
        lambda path, key, **kwargs: not key.endswith(TOPIC_FILE) and upload(path, key, **kwargs),
    )
    created: list[str] = []
    create_task = task_manager.create_task

    def recording_create_task(**kwargs):
        task = create_task(**kwargs)
        created.append(task.id)
        return task

    monkeypatch.setattr(task_manager, "create_task", recording_create_task)

    response = _post(api, boundaries, route, topic="graph search")

    boundaries.task_ids.extend(created)
    assert response.status_code == 500
    assert "note topic" in response.json()["detail"]
    # The combined upload fails before any task exists; the single uploads keep one failed task.
    assert len(created) == (0 if route == "slides-and-recording" else 1)
    for task_id in created:
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED
        assert "inputs" not in task.result
        retry = api.post(f"/api/file_parser/task/{task_id}/retry", data={"model": "gpt-6-luna"})
        assert retry.status_code == 400, retry.text
    assert boundaries.sent == []


@pytest.mark.parametrize("topic", ["graph search", None], ids=["topic", "no-topic"])
def test_html_note_generation_reads_the_topic_of_the_task(api, boundaries, monkeypatch, topic):
    folder = "25-01-01-00-00-html01"
    task_folder = resolve_user_task_folder(boundaries.username, folder)
    slides = os.path.join(task_folder, "slides_img", "all_pages.json")
    assert UniversalFileHandler.write_file(slides, '{"aaaa0000_001": "# Intro"}', require_s3_sync=True)
    save_topic(task_folder, topic)
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "<html/>"}}], "usage": {}}
    received: list[str | None] = []
    generate = note_routes.generate_html_note_with_poml

    def recording_generate(**kwargs):
        received.append(kwargs["topic"])
        return generate(**kwargs)

    monkeypatch.setattr(note_routes, "generate_html_note_with_poml", recording_generate)
    monkeypatch.setattr(poml_note_generator, "get_chat_service", lambda *_a, **_k: service)
    monkeypatch.setattr(note_routes, "validate_user_model_access", lambda *_a, **_k: None)
    monkeypatch.setattr(note_routes, "check_negative_balance", lambda *_a, **_k: None)
    monkeypatch.setattr(
        note_routes.gpt_handler, "get_endpoint_config", lambda *_a, **_k: SimpleNamespace(endpoint_id="builtin")
    )
    saved = SimpleNamespace(version=1, file_name="note.html", kept_current=False)
    monkeypatch.setattr(note_routes.generated_notes, "save_generated_note", lambda *_a, **_k: saved)

    response = api.post("/api/file_parser/generate-html-note", data={"task_folder": folder, "model": "gpt-6-luna"})

    assert response.status_code == 200, response.text
    boundaries.task_ids.append(response.json()["task_id"])
    assert task_manager.get_task(response.json()["task_id"]).status == TaskStatus.COMPLETED
    assert received == [topic]
    prompt = "\n".join(str(m["content"]) for m in service.generate_response.call_args.kwargs["messages"])
    assert ("本篇侧重点" in prompt, "graph search" in prompt) == (bool(topic), bool(topic))


@pytest.fixture
def destination(api, boundaries, monkeypatch):
    monkeypatch.setattr("app.shared.s3_service.S3Service", lambda **kwargs: boundaries.store)
    for module in (notes_routes, share_helpers):
        monkeypatch.setattr(module, "S3Service", lambda **kwargs: boundaries.store)
    course = api.post("/api/html_notes/courses/", json={"name": "Course"}).json()["id"]
    folder = api.post("/api/html_notes/folders/", json={"name": "F", "course_id": course}).json()["id"]
    yield {"folder_id": folder, "course_id": course}
    with Session(engine) as session:
        session.delete(session.get(NoteFolder, folder))
        session.commit()
        session.delete(session.get(Course, course))
        session.commit()


def _placement(task_folder):
    with Session(engine) as session:
        task = session.get(TaskJob, task_folder)
        return None if task is None else {"folder_id": task.folder_id, "course_id": task.course_id}


@one_backend
@pytest.mark.parametrize("route", ROUTES)
def test_placement_is_saved_before_dispatch_and_visible_with_the_first_note(
    api, boundaries, backend, route, destination, monkeypatch
):
    created = []
    dispatch = boundaries.sent

    class ObserveDispatch(list):
        def append(self, item):
            created.append(_placement(folder))
            dispatch.append(item)

    folder = "25-01-01-00-00-a1b2c3"
    boundaries.task_ids.append(folder)
    monkeypatch.setattr(boundaries, "sent", ObserveDispatch())
    monkeypatch.setattr("app.document_parsing.routes.create_task_identifier", lambda: folder)
    data = {} if route == "slides-and-recording" else {"task_folder": folder}
    response = _post(api, boundaries, route, **destination, **data)
    assert response.status_code == 200, response.text
    assert response.json()["task_folder"] == folder
    assert created and all(value == destination for value in created)
    for key, task_id in response.json().items():
        if key.endswith("task_id"):
            assert api.get(f"/api/file_parser/task/{task_id}").json()["short_id"] == folder

    boundaries.store.objects[f"users/{boundaries.username}/tasks/{folder}/note.md"] = b"# Waves"
    notes = api.get("/api/html_notes/list").json()
    assert len(notes) == 1
    assert {key: notes[0][key] for key in destination} == destination


@one_backend
def test_placement_survives_two_sources_user_move_and_retry(api, boundaries, backend, destination):
    folder = "25-01-01-00-00-a1b2c4"
    boundaries.task_ids.append(folder)
    slides = _post(api, boundaries, "slides", task_folder=folder, **destination)
    assert slides.status_code == 200, slides.text
    assert _placement(folder) == destination
    moved = api.patch(f"/api/html_notes/task/{folder}/course", json={"course_id": None})
    assert moved.status_code == 200, moved.text
    recording = _post(api, boundaries, "recording", task_folder=folder, **destination)
    assert recording.status_code == 200, recording.text
    task_id = slides.json()["task_id"]
    task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="interrupted")
    retry = api.post(f"/api/file_parser/task/{task_id}/retry", data={"model": "gpt-6-luna"})
    assert retry.status_code == 200, retry.text
    assert task_manager.get_task(task_id).short_id == folder
    assert _placement(folder) == {"folder_id": None, "course_id": None}


@one_backend
def test_placement_stays_with_the_shared_directory_when_parsing_reuses_a_transcript(
    api, boundaries, backend, destination
):
    folder = "25-01-01-00-00-a1b2c6"
    boundaries.task_ids.append(folder)
    for _ in range(2):
        response = _post(api, boundaries, "recording", task_folder=folder, selected_sources="transcript", **destination)
        assert response.status_code == 200, response.text
        task_id = response.json()["task_id"]
        run_dispatched(boundaries)
        assert_completed(task_id)
        task = api.get(f"/api/file_parser/task/{task_id}").json()
        assert task["short_id"] == task["result"]["workflow"]["task_folder"] == folder
        assert _placement(folder) == destination
    assert len(boundaries.stt_inputs) == 1


@one_backend
def test_placement_preserves_existing_file_without_metadata(api, boundaries, backend, destination):
    folder = "25-01-01-00-00-a1b2c5"
    boundaries.task_ids.append(folder)
    boundaries.store.objects[f"users/{boundaries.username}/tasks/{folder}/note.md"] = b"# Original"
    response = _post(api, boundaries, "slides", task_folder=folder, **destination)
    assert response.status_code == 200, response.text
    assert _placement(folder) is None


@one_backend
def test_placement_alone_is_invisible_on_failure_and_cancellation(api, boundaries, backend, destination):
    response = _post(api, boundaries, "slides", **destination)
    assert response.status_code == 200, response.text
    folder = response.json()["task_folder"]
    boundaries.task_ids.append(folder)
    assert _placement(folder) == destination
    task_manager.update_task_status(response.json()["task_id"], TaskStatus.FAILED, error_message="interrupted")

    def check_empty():
        assert api.get("/api/html_notes/list").json() == []
        assert api.get("/api/html_notes/search", params={"scope": "all", "q": "slides"}).json()["results"] == []
        assert api.get("/api/progress/courses").json()[0]["lesson_count"] == 0
        assert api.get("/api/html_notes/trash/").json() == []
        assert api.get("/api/html_notes/shares").json() == []
        assert api.post(f"/api/html_notes/task/{folder}/share", json={"duration_days": 1}).status_code == 404
        assert search_index.folder_note_counts(
            boundaries.username, f"clerk_{boundaries.username}", [destination["folder_id"]]
        ) == {}

    check_empty()
    deleted = api.delete(f"/api/html_notes/task/{folder}")
    assert deleted.status_code == 200, deleted.text
    assert not deleted.json()["restorable"]
    assert _placement(folder) is None
    check_empty()


@one_backend
@pytest.mark.parametrize("route", ROUTES)
def test_suggest_points_false_is_saved_before_dispatch_and_turns_suggestions_off(
    api, boundaries, backend, monkeypatch, route
):
    events: list[str] = []
    set_enabled = SuggestionStore.set_enabled

    def recording_set_enabled(self, user, task_id, enabled):
        events.append("save")
        return set_enabled(self, user, task_id, enabled)

    send_celery = execution._send_celery

    def recording_send(*args, **kwargs):
        events.append("dispatch")
        return send_celery(*args, **kwargs)

    monkeypatch.setattr(SuggestionStore, "set_enabled", recording_set_enabled)
    monkeypatch.setattr(execution, "_send_celery", recording_send)

    response = _post(api, boundaries, route, suggest_points="false")

    assert response.status_code == 200, response.text
    assert events == ["save", "dispatch"]
    folder = response.json()["task_folder"]
    scan = get_suggestion_store().scan(f"clerk_{boundaries.username}", folder)
    assert scan is not None and scan.enabled is False


@one_backend
@pytest.mark.parametrize("route", ROUTES)
def test_upload_without_suggest_points_writes_no_scan_row(api, boundaries, backend, monkeypatch, route):
    def unexpected(*_args, **_kwargs):
        raise AssertionError("A default upload must not write a suggestion choice")

    monkeypatch.setattr(SuggestionStore, "set_enabled", unexpected)

    response = _post(api, boundaries, route)

    assert response.status_code == 200, response.text
    folder = response.json()["task_folder"]
    assert get_suggestion_store().scan(f"clerk_{boundaries.username}", folder) is None


@one_backend
@pytest.mark.parametrize(
    "data",
    [{}, {"suggest_points": "true"}],
    ids=["omitted", "explicitly-true"],
)
def test_adding_material_to_a_disabled_note_keeps_suggestions_off(api, boundaries, backend, data):
    first = _post(api, boundaries, "slides", suggest_points="false")
    assert first.status_code == 200, first.text
    folder = first.json()["task_folder"]
    user = f"clerk_{boundaries.username}"
    assert get_suggestion_store().scan(user, folder).enabled is False

    second = _post(api, boundaries, "recording", task_folder=folder, **data)

    assert second.status_code == 200, second.text
    assert second.json()["task_folder"] == folder
    scan = get_suggestion_store().scan(user, folder)
    assert scan is not None and scan.enabled is False
