"""Retry and cancel routes drive the task state rules against the real task store."""

import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import execution, task_routes
from app.document_parsing.task_service import TaskStatus, TaskType, hold_run, task_manager
from tests.pdf_factory import make_pdf

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

INPUTS = {"keys": ["users/u/tasks/f/files/slides.pdf"]}


@pytest.fixture
def slides_task(authenticated_client_with_user):
    _client, username = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-4",
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id="folder-1",
    )
    task_manager.update_task_status(task.id, TaskStatus.PENDING, result={"inputs": INPUTS})
    yield task
    with Session(engine) as session:
        job = session.get(TaskJob, task.id)
        if job:
            session.delete(job)
        session.commit()


@pytest.fixture
def dispatchers():
    with (
        patch("app.document_parsing.task_routes.dispatch_slides_task") as slides,
        patch("app.document_parsing.task_routes.stop_dispatched_task", return_value="celery_task") as stop,
        patch("app.document_parsing.job_operations.stop_dispatched_task", stop),
    ):
        yield slides, stop


@pytest.fixture
def live_broker(monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(run_liveness, "_postgres_started_at", lambda: datetime.now(UTC) - timedelta(hours=1))
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    return broker


@pytest.mark.parametrize("terminal", [TaskStatus.FAILED, TaskStatus.CANCELLED, TaskStatus.TIMED_OUT])
def test_retry_reopens_a_terminal_task_and_dispatches_it(
    authenticated_client_with_user, slides_task, dispatchers, terminal
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(slides_task.id, terminal, progress=60, error_message="old")

    response = client.post(
        f"/api/file_parser/task/{slides_task.id}/retry", data={"model": "gpt-6-luna", "provider": "builtin"}
    )

    assert response.status_code == 200
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.progress == 0
    assert stored.error_message is None
    assert stored.result["inputs"] == INPUTS
    slides.assert_called_once()
    stop.assert_not_called()


def _set_updated_at(task_id: str, minutes_ago: int) -> None:
    when = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=minutes_ago)
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        job.updated_at = when
        session.add(job)
        session.commit()


def _retry_slides(client, task_id: str, model: str = "gpt-6-luna"):
    return client.post(f"/api/file_parser/task/{task_id}/retry", data={"model": model, "provider": "builtin"})


def test_retry_stops_the_old_run_of_a_stuck_task_before_reopening_it(
    authenticated_client_with_user, slides_task, dispatchers
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(slides_task.id, TaskStatus.PROCESSING, progress=40)
    _set_updated_at(slides_task.id, 31)

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    stop.assert_called_once()
    assert stop.call_args.args[0].id == slides_task.id
    assert task_manager.get_task(slides_task.id).status == TaskStatus.PENDING
    slides.assert_called_once()


def test_retry_after_cancel_dispatches_with_a_fresh_execution_run_id(
    authenticated_client_with_user, slides_task, dispatchers
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=30,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "old-run"}},
    )

    cancel = client.post(f"/api/file_parser/task/{slides_task.id}/cancel")
    assert cancel.status_code == 200, cancel.text
    assert task_manager.get_task(slides_task.id).status == TaskStatus.CANCELLED
    stop.assert_called_once()
    stop.reset_mock()

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.result["execution"]["run_id"] != "old-run"
    assert stored.result["inputs"] == INPUTS
    slides.assert_called_once()
    stop.assert_not_called()


def test_retry_of_a_just_dispatched_task_returns_already_running_without_side_effects(
    authenticated_client_with_user, slides_task, dispatchers
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    assert response.json() == {
        "task_id": slides_task.id,
        "status": "pending",
        "message": "Task is already running",
    }
    slides.assert_not_called()
    stop.assert_not_called()
    assert task_manager.get_task(slides_task.id).status == TaskStatus.PENDING


def test_concurrent_retries_of_a_cancelled_task_dispatch_only_once(
    authenticated_client_with_user, slides_task, dispatchers, monkeypatch
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(slides_task.id, TaskStatus.CANCELLED)
    barrier = threading.Barrier(2)
    resolve = task_routes.resolve_endpoint_for_dispatch

    def synced_resolve(*args, **kwargs):
        barrier.wait(timeout=30)
        return resolve(*args, **kwargs)

    monkeypatch.setattr(task_routes, "resolve_endpoint_for_dispatch", synced_resolve)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(_retry_slides, client, slides_task.id) for _ in range(2)]
        responses = [future.result(timeout=60) for future in futures]

    assert [response.status_code for response in responses] == [200, 200], [r.text for r in responses]
    assert sorted(response.json()["message"] for response in responses) == [
        "Slides task retry started with model gpt-6-luna",
        "Task is already running",
    ]
    slides.assert_called_once()
    stop.assert_not_called()
    assert task_manager.get_task(slides_task.id).status == TaskStatus.PENDING


def test_dispatch_failure_marks_the_task_failed_and_a_second_retry_succeeds(
    authenticated_client_with_user, slides_task, dispatchers
):
    client, _ = authenticated_client_with_user
    slides, _stop = dispatchers
    task_manager.update_task_status(slides_task.id, TaskStatus.CANCELLED)
    slides.side_effect = RuntimeError("broker down")

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 500, response.text
    assert response.json()["detail"] == "Failed to start the retry"
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.FAILED
    assert stored.error_message == "broker down"

    slides.side_effect = None
    retry = _retry_slides(client, slides_task.id)

    assert retry.status_code == 200, retry.text
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.error_message is None
    assert slides.call_count == 2


def test_dispatch_failure_truncates_the_error_message_to_500_characters(
    authenticated_client_with_user, slides_task, dispatchers
):
    client, _ = authenticated_client_with_user
    slides, _stop = dispatchers
    task_manager.update_task_status(slides_task.id, TaskStatus.FAILED)
    slides.side_effect = RuntimeError("x" * 800)

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 500, response.text
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.FAILED
    assert stored.error_message == "x" * 500


def test_retry_writes_the_new_model(authenticated_client_with_user, slides_task, dispatchers):
    client, _ = authenticated_client_with_user
    task_manager.update_task_status(slides_task.id, TaskStatus.FAILED)

    response = _retry_slides(client, slides_task.id, model="claude-opus-5-5")

    assert response.status_code == 200, response.text
    assert task_manager.get_task(slides_task.id).model == "claude-opus-5-5"


def test_a_superseded_run_cannot_write_after_the_retry_claim(
    authenticated_client_with_user, slides_task, dispatchers, live_broker
):
    client, _ = authenticated_client_with_user
    slides, _stop = dispatchers
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=35,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "old-run"}},
    )
    _set_updated_at(slides_task.id, 31)

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    new_run_id = task_manager.get_task(slides_task.id).result["execution"]["run_id"]
    assert new_run_id and new_run_id != "old-run"
    with hold_run([slides_task.id], "old-run"):
        assert task_manager.should_stop(slides_task.id) is True
        assert task_manager.update_task_status(slides_task.id, TaskStatus.PROCESSING, progress=80) is False
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.progress == 0
    with hold_run([slides_task.id], new_run_id):
        assert task_manager.update_task_status(slides_task.id, TaskStatus.PROCESSING, progress=10) is True
    assert task_manager.get_task(slides_task.id).status == TaskStatus.PROCESSING


def test_a_late_worker_update_cannot_undo_a_cancel_request(authenticated_client_with_user, slides_task):
    client, _ = authenticated_client_with_user
    task_manager.update_task_status(slides_task.id, TaskStatus.PROCESSING, progress=20)

    with patch("app.document_parsing.job_operations.stop_dispatched_task", return_value="celery_task"):
        response = client.post(f"/api/file_parser/task/{slides_task.id}/cancel")
    assert response.status_code == 200
    task_manager.update_task_status(slides_task.id, TaskStatus.PROCESSING, progress=75)

    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.CANCELLED
    assert stored.progress == 20


def test_prerequisite_retry_reopens_a_failed_note_task_and_dispatches_it(authenticated_client_with_user):
    _, username = authenticated_client_with_user
    clerk_id = f"clerk_{username}"
    made = []
    for task_type in (TaskType.SLIDES, TaskType.RECORDING, TaskType.NOTE_GENERATION):
        made.append(
            task_manager.create_task(
                task_type=task_type, model="gpt-4", original_filename="x", clerk_user_id=clerk_id, short_id="wf-folder"
            )
        )
    slides, recording, note = made
    workflow = {
        "workflow": {
            "slides_task_id": slides.id,
            "recording_task_id": recording.id,
            "note_task_id": note.id,
            "task_folder": "wf-folder",
        }
    }
    for task in made:
        task_manager.update_task_status(task.id, TaskStatus.PENDING, result=workflow)
    task_manager.update_task_status(slides.id, TaskStatus.COMPLETED, progress=100)
    task_manager.update_task_status(recording.id, TaskStatus.COMPLETED, progress=100)
    task_manager.update_task_status(note.id, TaskStatus.FAILED, error_message="Slides task failed")

    try:
        with (
            patch.object(execution, "dispatch_note_generation") as dispatch,
            patch.object(execution, "get_username_by_clerk_id", return_value=username),
        ):
            execution.reconcile_workflow_after_prerequisite_change(slides.id)

        stored = task_manager.get_task(note.id)
        assert stored.status == TaskStatus.PROCESSING
        assert stored.error_message is None
        dispatch.assert_called_once()
    finally:
        with Session(engine) as session:
            for task in made:
                job = session.get(TaskJob, task.id)
                if job:
                    session.delete(job)
            session.commit()


def _completed_task_with_failed_image(slides_task, monkeypatch, failed_keys=("page_001",)):
    from app.document_parsing import helpers, slides_processor
    from app.shared.path_helper import UniversalFileHandler

    monkeypatch.setattr(UniversalFileHandler, "ensure_file", staticmethod(lambda _path, **_kwargs: True))
    monkeypatch.setattr(helpers, "count_pdf_pages", lambda _path: len(failed_keys))
    monkeypatch.setattr(slides_processor, "count_pdf_pages", lambda _path: len(failed_keys))
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": "/tmp/skiplec-retry-images/slides_img",
            "failed_images": [{"page_key": key, "error": "x"} for key in failed_keys],
            "original_filenames": ["slides.pdf"],
            "inputs": {"keys": ["users/u/tasks/folder/slides.pdf"]},
            "execution": {"backend": "celery"},
        },
    )


def _retry_images(client, task_id, image_keys=("page_001",)):
    return client.post(
        f"/api/file_parser/task/{task_id}/retry-images",
        json={"image_keys": list(image_keys), "model": "gpt-6-luna", "provider": "builtin"},
    )


def _after_first_completed_check(monkeypatch, action):
    """Run `action` inside the first image retry that has passed the COMPLETED check but not yet claimed the task."""
    from app.document_parsing import image_retry

    resolve = image_retry.resolve_endpoint_for_dispatch
    first = iter([action])

    def hooked(*args, **kwargs):
        next(first, lambda: None)()
        return resolve(*args, **kwargs)

    monkeypatch.setattr(image_retry, "resolve_endpoint_for_dispatch", hooked)


def test_retry_images_runs_as_api_process_work_and_completes(
    authenticated_client_with_user, slides_task, monkeypatch
):
    client, _ = authenticated_client_with_user
    _completed_task_with_failed_image(slides_task, monkeypatch)
    seen = {}

    def fake_generate(*_args, **_kwargs):
        seen["during"] = task_manager.get_task(slides_task.id)
        return SimpleNamespace(failed_images=[])

    with patch("app.document_parsing.slides_recipe.run_slides", fake_generate):
        response = _retry_images(client, slides_task.id)

    assert response.status_code == 200
    assert seen["during"].status == TaskStatus.PROCESSING
    assert seen["during"].result["execution"]["backend"] == "api"
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.progress == 100


@pytest.mark.parametrize("error", [RuntimeError("all images failed"), ValueError("unexpected")])
def test_retry_images_returns_the_task_to_completed_when_the_retry_cannot_run(
    authenticated_client_with_user, slides_task, monkeypatch, error
):
    client, _ = authenticated_client_with_user
    _completed_task_with_failed_image(slides_task, monkeypatch)

    def fake_generate(*_args, **_kwargs):
        raise error

    with patch("app.document_parsing.slides_recipe.run_slides", fake_generate):
        try:
            response = _retry_images(client, slides_task.id)
            assert response.status_code == 500
        except ValueError:
            assert isinstance(error, ValueError)

    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.result["failed_images"] == [{"page_key": "page_001", "error": "x"}]


def test_concurrent_image_retries_run_once(authenticated_client_with_user, slides_task, monkeypatch):
    client, _ = authenticated_client_with_user
    _completed_task_with_failed_image(slides_task, monkeypatch)
    late_checked, winner_running, late_answered = threading.Event(), threading.Event(), threading.Event()
    runs = []

    def hold_late_request():
        late_checked.set()
        assert winner_running.wait(30)

    def fake_generate(*_args, **_kwargs):
        runs.append(task_manager.get_task(slides_task.id))
        if len(runs) == 1:
            winner_running.set()
            assert late_answered.wait(30)
        return SimpleNamespace(failed_images=[])

    _after_first_completed_check(monkeypatch, hold_late_request)
    with (
        patch("app.document_parsing.slides_recipe.run_slides", fake_generate),
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        late = pool.submit(_retry_images, client, slides_task.id)
        assert late_checked.wait(30)
        winner = pool.submit(_retry_images, client, slides_task.id)
        try:
            late_response = late.result(timeout=60)
            after_late = task_manager.get_task(slides_task.id)
        finally:
            late_answered.set()
        winner_response = winner.result(timeout=60)

    assert late_response.status_code == 409, late_response.text
    assert after_late == runs[0]
    assert winner_response.status_code == 200, winner_response.text
    assert len(runs) == 1
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.result["failed_images"] == []


def test_image_retry_keeps_pages_another_retry_finished_during_its_checks(
    authenticated_client_with_user, slides_task, monkeypatch
):
    client, _ = authenticated_client_with_user
    _completed_task_with_failed_image(slides_task, monkeypatch, ("page_001", "page_002"))
    other = []

    _after_first_completed_check(
        monkeypatch, lambda: other.append(_retry_images(client, slides_task.id, ["page_001"]))
    )
    with patch(
        "app.document_parsing.slides_recipe.run_slides",
        lambda *_args, **_kwargs: SimpleNamespace(failed_images=[]),
    ):
        response = _retry_images(client, slides_task.id, ["page_002"])

    assert other[0].status_code == 200, other[0].text
    assert [image["page_key"] for image in other[0].json()["failed_images"]] == ["page_002"]
    assert response.status_code == 200, response.text
    assert response.json()["failed_images"] == []
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.result["failed_images"] == []


@pytest.mark.parametrize("images", [False, True])
@pytest.mark.parametrize(("model", "provider", "code"), [
    ("unlisted", "", None),
    ("unlisted", "builtin", "model_unavailable"),
    ("gpt-6-luna", "removed", "endpoint_missing"),
    ("gpt-6-luna", "openrouter", "endpoint_missing"),
])
def test_retry_denies_before_stopping_or_removing_checkpoints(
    authenticated_client_with_user, slides_task, dispatchers, monkeypatch, images, model, provider, code
):
    client, _ = authenticated_client_with_user
    if images:
        _completed_task_with_failed_image(slides_task, monkeypatch)
    path = f"/api/file_parser/task/{slides_task.id}/retry"
    params = {"model": model, "provider": provider}
    with patch("app.shared.path_helper.UniversalFileHandler.remove") as remove:
        response = (
            client.post(path + "-images", json={**params, "image_keys": ["page_001"]})
            if images else client.post(path, data=params)
        )
    if code:
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == code
    else:
        assert response.status_code == 403
    remove.assert_not_called()
    for dispatcher in dispatchers:
        dispatcher.assert_not_called()
    assert task_manager.get_task(slides_task.id).status == (TaskStatus.COMPLETED if images else TaskStatus.PENDING)


def test_retry_denies_an_unconfigured_platform_before_stopping_or_removing(
    authenticated_client_with_user, slides_task, dispatchers
):
    """A model-dependent retry on an unconfigured platform answers the shared 503
    before the old run is stopped or any checkpoint is removed."""
    from app.core.db_models import PlatformProviderConfig

    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()

    client, _ = authenticated_client_with_user
    with patch("app.shared.path_helper.UniversalFileHandler.remove") as remove:
        response = client.post(
            f"/api/file_parser/task/{slides_task.id}/retry", data={"model": "gpt-6-luna", "provider": "builtin"}
        )

    assert response.status_code == 503, response.text
    assert "not configured" in response.json()["detail"]
    remove.assert_not_called()
    for dispatcher in dispatchers:
        dispatcher.assert_not_called()
    assert task_manager.get_task(slides_task.id).status == TaskStatus.PENDING


@pytest.mark.parametrize(("sources", "expected"), [(["transcript"], 200), (["screenshot"], 403)])
def test_recording_retry_checks_only_models_used_for_screenshots(authenticated_client_with_user, sources, expected):
    client, username = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.RECORDING, model="unused", original_filename="clip.mp3",
        clerk_user_id=f"clerk_{username}", short_id="audio",
    )
    task_manager.update_task_status(task.id, TaskStatus.FAILED, result={
        "inputs": {"file_key": "clip.mp3"}, "workflow": {"recording": {"sources": sources}},
    })
    with patch("app.document_parsing.task_routes.dispatch_recording_task") as dispatch:
        response = client.post(f"/api/file_parser/task/{task.id}/retry", data={"model": "unused"})
    assert response.status_code == expected, response.text
    if expected == 200:
        assert dispatch.call_args.kwargs["spec"].sources == ("transcript",)
    else:
        dispatch.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.FAILED


@pytest.mark.parametrize(("sources", "expected"), [(["transcript"], 200), (["screenshot"], 422)])
def test_recording_retry_requires_a_model_only_for_screenshots(authenticated_client_with_user, sources, expected):
    client, username = authenticated_client_with_user
    task = task_manager.create_task(
        task_type=TaskType.RECORDING, model="", original_filename="clip.mp3",
        clerk_user_id=f"clerk_{username}", short_id="audio",
    )
    task_manager.update_task_status(task.id, TaskStatus.FAILED, result={
        "inputs": {"file_key": "clip.mp3"}, "workflow": {"recording": {"sources": sources}},
    })
    with patch("app.document_parsing.task_routes.dispatch_recording_task") as dispatch:
        response = client.post(f"/api/file_parser/task/{task.id}/retry", data={"provider": "builtin"})
    assert response.status_code == expected, response.text
    if expected == 200:
        assert dispatch.call_args.kwargs["model"] == ""
        assert dispatch.call_args.kwargs["provider"] == "builtin"
        assert dispatch.call_args.kwargs["spec"].sources == ("transcript",)
        assert task_manager.get_task(task.id).status == TaskStatus.PENDING
    else:
        dispatch.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.FAILED
        assert response.json()["detail"] == "Choose a model before retrying this task."


def _frames_task(username, task_root, frames, failed_keys):

    from app.document_parsing.task_service import task_manager

    frames.mkdir(parents=True, exist_ok=True)
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model="gpt-4",
        original_filename="lecture.mp4",
        clerk_user_id=f"clerk_{username}",
        short_id=task_root.name,
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(frames),
            "failed_images": [{"page_key": key, "error": "x"} for key in failed_keys],
            "execution": {"backend": "celery"},
        },
    )
    return task


def _cleanup_task(task_id):
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import TaskJob

    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        if job:
            session.delete(job)
        session.commit()


def test_retry_images_for_frames_uses_selected_artifact_in_local_mode(
    authenticated_client_with_user, tmp_path, monkeypatch
):
    from app.auth.dependencies import CurrentUser, get_current_user
    from app.core.config import settings
    from app.kernel.artifact_legacy import record_frame_lists
    from app.main import app

    client, username = authenticated_client_with_user
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setitem(
        app.dependency_overrides,
        get_current_user,
        lambda: CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user"),
    )
    task_root = tmp_path / "retry-selected"
    frames = task_root / "frames"
    frames.mkdir(parents=True)
    (frames / "frame_00_00.jpg").write_bytes(b"one")
    (frames / "frame_00_30.jpg").write_bytes(b"one")
    record_frame_lists(str(task_root), ["frame_00_00.jpg", "frame_00_30.jpg"], ["frame_00_00.jpg"])
    task = _frames_task(username, task_root, frames, ["frame_00_00"])
    captured = {}

    def fake_generate(_inputs, _options, *, given=None, until=None):
        captured["selection"] = given["select"]
        return SimpleNamespace(failed_images=[])

    try:
        with patch("app.document_parsing.recording_recipes.run_screenshots", fake_generate):
            response = client.post(
                f"/api/file_parser/task/{task.id}/retry-images",
                json={"image_keys": ["frame_00_00"], "model": "gpt-6-luna"},
            )
    finally:
        _cleanup_task(task.id)

    assert response.status_code == 200, response.text
    assert captured["selection"].names == ["frame_00_00.jpg"]


def test_retry_images_for_frames_falls_back_to_all_pages_keys_and_failed_keys(
    authenticated_client_with_user, tmp_path, monkeypatch
):
    import json

    from app.auth.dependencies import CurrentUser, get_current_user
    from app.core.config import settings
    from app.main import app

    client, username = authenticated_client_with_user
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setitem(
        app.dependency_overrides,
        get_current_user,
        lambda: CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user"),
    )
    task_root = tmp_path / "retry-fallback"
    frames = task_root / "frames"
    frames.mkdir(parents=True)
    (frames / "all_pages.json").write_text(
        json.dumps({"frame_00_00": {"detailed_markdown": "a"}, "frame_00_30": {"detailed_markdown": "b"}}),
        encoding="utf-8",
    )
    task = _frames_task(username, task_root, frames, ["frame_01_00"])
    captured = {}

    def fake_generate(_inputs, _options, *, given=None, until=None):
        captured["selection"] = given["select"]
        return SimpleNamespace(failed_images=[])

    try:
        with patch("app.document_parsing.recording_recipes.run_screenshots", fake_generate):
            response = client.post(
                f"/api/file_parser/task/{task.id}/retry-images",
                json={"image_keys": ["frame_01_00"], "model": "gpt-6-luna"},
            )
    finally:
        _cleanup_task(task.id)

    assert response.status_code == 200, response.text
    assert captured["selection"].names == ["frame_00_00", "frame_00_30", "frame_01_00"]


def test_retry_images_for_slides_maps_multi_pdf_pages_from_stored_filenames(
    authenticated_client_with_user, slides_task, tmp_path, monkeypatch
):
    import hashlib

    from app.shared.path_helper import UniversalFileHandler

    client, _ = authenticated_client_with_user
    task_root = tmp_path / "multi-pdf"
    image_folder = task_root / "slides_img"
    image_folder.mkdir(parents=True)
    stored_pdfs = [task_root / "stored-first.pdf", task_root / "stored-second.pdf"]
    stored_pdfs[0].write_bytes(make_pdf(2))
    stored_pdfs[1].write_bytes(make_pdf())
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(image_folder),
            "failed_images": [{"page_key": "page_003", "error": "x"}],
            "original_filenames": ["first.pdf", "second.pdf"],
            "inputs": {
                "keys": [
                    "users/u/tasks/folder/stored-first.pdf",
                    "users/u/tasks/folder/stored-second.pdf",
                ]
            },
            "execution": {"backend": "celery"},
        },
    )
    ensured: list[str] = []
    real_ensure_file = UniversalFileHandler.ensure_file
    monkeypatch.setattr(
        UniversalFileHandler,
        "ensure_file",
        staticmethod(lambda path, **kwargs: ensured.append(path) or real_ensure_file(path, **kwargs)),
    )
    captured = {}

    def fake_generate(_inputs, _options, *, given=None, until=None):
        captured["selection"] = given["select"]
        return SimpleNamespace(failed_images=[])

    with patch("app.document_parsing.slides_recipe.run_slides", fake_generate):
        response = client.post(
            f"/api/file_parser/task/{slides_task.id}/retry-images",
            json={
                "image_keys": ["page_003"],
                "model": "gpt-6-luna",
                "provider": "builtin",
            },
        )

    assert response.status_code == 200, response.text
    assert ensured == [str(path) for path in stored_pdfs]
    transform = captured["selection"].page_key
    assert transform("page_001") == f"{hashlib.sha256(b'first.pdf').hexdigest()[:8]}_001"
    assert transform("page_002") == f"{hashlib.sha256(b'first.pdf').hexdigest()[:8]}_002"
    assert transform("page_003") == f"{hashlib.sha256(b'second.pdf').hexdigest()[:8]}_001"


def test_retry_images_for_slides_fails_when_source_pdf_is_unavailable(
    authenticated_client_with_user, slides_task, tmp_path, monkeypatch
):
    from app.shared.path_helper import UniversalFileHandler

    client, _ = authenticated_client_with_user
    task_root = tmp_path / "missing-pdf"
    image_folder = task_root / "slides_img"
    image_folder.mkdir(parents=True)
    (task_root / "stored-first.pdf").write_bytes(make_pdf())
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(image_folder),
            "failed_images": [{"page_key": "page_002", "error": "x"}],
            "original_filenames": ["first.pdf", "second.pdf"],
            "inputs": {
                "keys": [
                    "users/u/tasks/folder/stored-first.pdf",
                    "users/u/tasks/folder/stored-second.pdf",
                ]
            },
            "execution": {"backend": "celery"},
        },
    )
    monkeypatch.setattr(
        UniversalFileHandler,
        "ensure_file",
        staticmethod(lambda path, **_kwargs: path.endswith("stored-first.pdf")),
    )
    removed: list[str] = []
    monkeypatch.setattr(
        UniversalFileHandler,
        "remove",
        staticmethod(lambda path: removed.append(path) or True),
    )
    generated: list[dict] = []

    with patch(
        "app.document_parsing.slides_recipe.run_slides",
        lambda *_args, **_kwargs: generated.append(_kwargs),
    ):
        response = client.post(
            f"/api/file_parser/task/{slides_task.id}/retry-images",
            json={
                "image_keys": ["page_002"],
                "model": "gpt-6-luna",
                "provider": "builtin",
            },
        )

    assert response.status_code == 400
    assert "source PDF is not available: second.pdf" in response.json()["detail"]
    assert generated == []
    assert removed == []
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.result["failed_images"] == [{"page_key": "page_002", "error": "x"}]


def test_retry_images_for_slides_rejects_unmapped_page_keys_before_removing_checkpoints(
    authenticated_client_with_user, slides_task, tmp_path, monkeypatch
):
    from app.shared.path_helper import UniversalFileHandler

    client, _ = authenticated_client_with_user
    task_root = tmp_path / "unmapped-page"
    image_folder = task_root / "slides_img"
    image_folder.mkdir(parents=True)
    (task_root / "stored-first.pdf").write_bytes(make_pdf())
    checkpoint = image_folder / "page_002.json"
    checkpoint.write_text('{"detailed_markdown": "kept"}', encoding="utf-8")
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.COMPLETED,
        progress=100,
        result={
            "image_folder": str(image_folder),
            "failed_images": [{"page_key": "page_002", "error": "x"}],
            "original_filenames": ["first.pdf"],
            "inputs": {"keys": ["users/u/tasks/folder/stored-first.pdf"]},
            "execution": {"backend": "celery"},
        },
    )
    removed: list[str] = []
    monkeypatch.setattr(
        UniversalFileHandler,
        "remove",
        staticmethod(lambda path: removed.append(path) or True),
    )
    generated: list[dict] = []

    with patch(
        "app.document_parsing.slides_recipe.run_slides",
        lambda *_args, **_kwargs: generated.append(_kwargs),
    ):
        response = client.post(
            f"/api/file_parser/task/{slides_task.id}/retry-images",
            json={"image_keys": ["page_002"], "model": "gpt-6-luna", "provider": "builtin"},
        )

    assert response.status_code == 400
    assert "Cannot map slide page key page_002" in response.json()["detail"]
    assert removed == []
    assert checkpoint.exists()
    assert generated == []
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED
    assert stored.result["failed_images"] == [{"page_key": "page_002", "error": "x"}]


def test_retry_of_a_lost_slides_run_claims_it_at_once_and_dispatches_once(
    authenticated_client_with_user, slides_task, dispatchers, live_broker
):
    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=40,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "killed-slides-run"}},
    )
    _set_updated_at(slides_task.id, 1)

    response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    assert response.json()["message"] == "Slides task retry started with model gpt-6-luna"
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PENDING
    assert stored.progress == 0
    assert stored.error_message is None
    assert stored.result["inputs"] == INPUTS
    assert stored.result["execution"]["backend"] == "api"
    slides.assert_called_once()
    stop.assert_not_called()


def test_retry_keeps_a_lock_held_slides_run_as_already_running(
    authenticated_client_with_user, slides_task, dispatchers, live_broker
):
    from app.persistence import locking

    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=40,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "busy-slides-run"}},
    )
    _set_updated_at(slides_task.id, 120)
    live_broker.unacked("busy-slides-run", delivered_at=datetime.now(UTC).timestamp() - 7200)

    with locking.held_lock("task-run:busy-slides-run"):
        response = _retry_slides(client, slides_task.id)

    assert response.status_code == 200, response.text
    assert response.json() == {
        "task_id": slides_task.id,
        "status": "processing",
        "message": "Task is already running",
    }
    slides.assert_not_called()
    stop.assert_not_called()
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.PROCESSING
    assert stored.progress == 40
    assert stored.error_message is None


def test_retry_of_a_killed_slides_run_reuses_completed_pages_without_an_upstream_call(
    authenticated_client_with_user, slides_task, dispatchers, live_broker, data_tmp_path, monkeypatch
):
    import base64
    import json
    from pathlib import Path

    from app.document_parsing import slides_processor, slides_recipe
    from app.document_parsing.description_carryover import picture_input_sha256
    from app.document_parsing.task_specs import SlidesSpec
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
    from app.llm.gpt_handler import gpt_handler
    from app.shared.stage_inputs import file_sha256

    client, _ = authenticated_client_with_user
    slides, stop = dispatchers
    base = data_tmp_path / "slides-reuse"
    image_folder = base / "slides_img"
    image_folder.mkdir(parents=True)
    page_one = image_folder / "page_001.png"
    page_two = image_folder / "page_002.png"
    page_one.write_bytes(b"page one")
    page_two.write_bytes(b"page two")
    (image_folder / "page_001.json").write_text(
        json.dumps(
            {
                "detailed_markdown": "already described",
                "input_sha256": picture_input_sha256(file_sha256(str(page_one))),
            }
        ),
        encoding="utf-8",
    )
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=50,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "killed-slides-run"}},
    )
    _set_updated_at(slides_task.id, 1)
    response = _retry_slides(client, slides_task.id)
    assert response.status_code == 200, response.text
    assert slides.call_count == 1
    assert stop.call_count == 0

    calls: list[str] = []
    names_by_bytes = {b"page one": "page_001", b"page two": "page_002"}

    class FakeService:
        provider_id = "builtin"

        def generate_response(self, *, messages, model, **_kwargs):
            for message in messages:
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                for part in content:
                    if part.get("type") == "image_url":
                        data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                        calls.append(names_by_bytes[data])
            return {
                "choices": [{"message": {"content": "new page description"}, "finish_reason": "stop"}],
                "usage": {"total_tokens": 7},
            }

    monkeypatch.setattr(
        "app.llm.gpt_handler.get_chat_service", lambda *_args, **_kwargs: FakeService()
    )
    monkeypatch.setattr(
        gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(
            driver="openai_chat", api_key="key", base_url="http://llm", endpoint_id="builtin"
        ),
    )
    monkeypatch.setattr(slides_recipe, "dedup_slides", lambda folder, *_args, **_kwargs: (
        sorted(path.name for path in Path(folder).glob("page_*.png")),
        [],
    ))
    monkeypatch.setattr(slides_processor, "record_slide_pages", lambda *_args, **_kwargs: [])
    workspace = workspace_for_task_folder(str(base))
    try:
        slides_processor.process_slides_task(
            task_id=slides_task.id,
            file_paths=[],
            model="gpt-6-luna",
            original_filenames=["slides.pdf"],
            spec=SlidesSpec(),
            provider="builtin",
            base_dir=str(base),
        )
    finally:
        get_artifact_store().delete_workspaces([workspace])

    assert calls == ["page_002"]
    stored = task_manager.get_task(slides_task.id)
    assert stored.status == TaskStatus.COMPLETED, stored.error_message
    assert stored.progress == 100


def test_active_tasks_returns_a_newly_lost_task_as_timed_out_once(
    authenticated_client_with_user, slides_task, live_broker, monkeypatch
):
    from app.document_parsing import run_liveness

    client, _ = authenticated_client_with_user
    task_manager.update_task_status(
        slides_task.id,
        TaskStatus.PROCESSING,
        progress=40,
        result={"inputs": INPUTS, "execution": {"backend": "celery", "run_id": "lost-active-run"}},
    )
    _set_updated_at(slides_task.id, 5)
    load = run_liveness._active_celery_tasks
    monkeypatch.setattr(
        run_liveness,
        "_active_celery_tasks",
        lambda: [task for task in load() if task.id == slides_task.id],
    )

    response = client.get("/api/file_parser/tasks/active")

    assert response.status_code == 200, response.text
    tasks = {task["task_id"]: task for task in response.json()["tasks"]}
    assert tasks[slides_task.id]["status"] == "timed_out"
    assert tasks[slides_task.id]["error_message"] == run_liveness.LOST_RUN_MESSAGE
    assert task_manager.get_task(slides_task.id).status == TaskStatus.TIMED_OUT

    later = client.get("/api/file_parser/tasks/active")
    assert later.status_code == 200, later.text
    assert slides_task.id not in {task["task_id"] for task in later.json()["tasks"]}
