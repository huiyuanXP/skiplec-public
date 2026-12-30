"""The note_enrichment job saves through the notes save path and never overwrites edits made while it ran."""

import hashlib
import json
import shutil
from collections import Counter
from contextlib import contextmanager, nullcontext
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, Mock, patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.document_parsing import enrichment_job, execution
from app.document_parsing.execution import dispatch_note_enrichment
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, record_json_artifact, workspace_for_task_folder
from app.kernel.operations import OperationCaller, execute_operation
from app.note_generation.chaptered.models import Usage
from app.note_generation.enrichment import operations, pipeline
from app.note_generation.enrichment.pipeline import EnrichManifest, EnrichmentFailed, EnrichResult
from app.notes import note_helpers, note_store
from app.notes.note_store import CurrentNote, NoteVersionConflict, SavedNote
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_enrichment import ALIGNMENT, NOTE, VTT, FakeLLM

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller.session(OWNER)
EXPECTED_CALLS = Counter(["align", "## 一、Markov 基础", "## 二、Poisson 分布", "extra"])


class WorkerKilled(BaseException):
    """The worker process died at this point."""


def _task() -> Task:
    return Task(
        id="enrich-1",
        type=TaskType.NOTE_ENRICHMENT,
        status=TaskStatus.PENDING,
        clerk_user_id="clerk_u",
        model="claude-opus-5-5",
        short_id="t1",
        original_filename="Note enrichment for t1",
        created_at=datetime(2026, 11, 1),
        updated_at=datetime(2026, 11, 1),
        result={"workflow": {"task_folder": "t1", "model": "claude-opus-5-5", "provider": "builtin"}},
    )


def _run(base_version: int, save_outcome, saved: list):
    def fake_enrich(run, note_file, *, save_note, **kwargs):
        save_note("# enriched\n")
        manifest = EnrichManifest(
            job_id="enrich-1", status="completed", started_at="", model=run.options.model, language="中文",
            note_file=note_file, usage=Usage(output_tokens=10),
        )
        return EnrichResult(markdown="# enriched\n", manifest=manifest)

    updates: list[tuple] = []
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status", side_effect=lambda *a, **k: updates.append((a, k))),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(
            enrichment_job.note_store,
            "read_current_note",
            return_value=CurrentNote("Lecture.md", "# old\n", base_version),
        ),
        patch.object(enrichment_job.note_store, "save_note", side_effect=save_outcome),
        patch.object(enrichment_job, "recording_files", return_value=["l.m4a"]),
        patch.object(enrichment_job, "load_enrich_inputs"),
        patch.object(enrichment_job, "record_original"),
        patch.object(enrichment_job, "enrich_note", side_effect=fake_enrich),
    ):
        enrichment_job.run_note_enrichment("enrich-1")
    return updates[-1]


def test_saves_the_enriched_note_and_bumps_the_version():
    def save_note(*args, **kwargs):
        return SavedNote(version=4, file_name="Lecture.md", saved_at=datetime(2026, 11, 1))

    args, kwargs = _run(3, save_note, [])
    assert args[1] == TaskStatus.COMPLETED
    assert kwargs["result"]["version"] == 4


def test_save_uses_base_version_from_enrichment():
    calls: list = []

    def save_note(*args, **kwargs):
        calls.append((args, kwargs))
        return SavedNote(version=4, file_name="Lecture.md", saved_at=datetime(2026, 11, 1))

    _run(3, save_note, [])
    assert calls == [
        (
            ("u", "t1", "# enriched\n"),
            {
                "source": "enrichment",
                "expected_version": 3,
                "file_name": "Lecture.md",
                "expected_file_name": "Lecture.md",
                "language": None,
                "before_replace": ANY,
            },
        )
    ]


def test_edit_saved_during_the_job_wins_and_the_job_fails():
    def conflict(*args, **kwargs):
        raise NoteVersionConflict(4)

    args, kwargs = _run(3, conflict, [])
    assert args[1] == TaskStatus.FAILED
    assert "edited" in kwargs["error_message"]


def test_job_uses_the_real_note_when_a_newer_image_sidecar_exists(tmp_path):
    import os

    from app.notes import note_helpers

    (tmp_path / "note.md").write_text("# Note\n", encoding="utf-8")
    (tmp_path / ".note_version").write_text("1", encoding="utf-8")
    sidecar = tmp_path / "note_with_images.md"
    sidecar.write_text("# Sidecar\n", encoding="utf-8")
    os.utime(tmp_path / "note.md", (1000, 1000))
    os.utime(sidecar, (2000, 2000))
    seen: list[tuple[str, ...]] = []

    def fake_enrich(run, note_file, *, save_note, **kwargs):
        seen.append((str(run.folder), note_file))
        save_note("# enriched\n")
        manifest = EnrichManifest(
            job_id="enrich-1", status="completed", started_at="", model=run.options.model, language="中文",
            note_file=note_file, usage=Usage(output_tokens=10),
        )
        return EnrichResult(markdown="# enriched\n", manifest=manifest)

    def fake_save(*args, **kwargs):
        seen.append(("save", kwargs["file_name"], kwargs["expected_file_name"]))
        return SavedNote(version=2, file_name=kwargs["file_name"], saved_at=datetime(2026, 11, 1))

    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status"),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value=str(tmp_path)),
        patch.object(note_helpers, "_use_object_storage", return_value=False),
        patch.object(note_helpers, "resolve_user_task_folder", return_value=str(tmp_path)),
        patch.object(note_helpers, "_get_task_lock", return_value=nullcontext()),
        patch.object(enrichment_job.note_store, "named_lock", lambda _name, timeout=None: nullcontext()),
        patch.object(enrichment_job.note_store, "save_note", side_effect=fake_save),
        patch.object(enrichment_job, "recording_files", return_value=[]),
        patch.object(enrichment_job, "load_enrich_inputs"),
        patch.object(enrichment_job, "enrich_note", side_effect=fake_enrich),
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    assert seen == [(str(tmp_path), "note.md"), ("save", "note.md", "note.md")]


@pytest.mark.parametrize(
    ("read", "message"),
    [({"return_value": None}, "note.md"), ({"side_effect": StorageReadError("storage is down")}, "storage is down")],
)
def test_missing_or_unreadable_note_body_fails_the_job_before_model_work(read, message):
    updates: list[tuple] = []
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status", side_effect=lambda *a, **k: updates.append((a, k))),
        patch.object(enrichment_job.task_manager, "should_stop", return_value=False),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(enrichment_job, "already_enriched", return_value=False),
        patch.object(enrichment_job, "load_enrich_inputs", return_value=SimpleNamespace(transcript_sha256="sha")),
        patch.object(enrichment_job.note_store, "read_current_note", **read),
        patch.object(enrichment_job, "enrich_note") as pipeline,
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    args, kwargs = updates[-1]
    assert args[1] == TaskStatus.FAILED
    assert kwargs["error_message"] == message
    pipeline.assert_not_called()


def test_pipeline_uses_the_locked_snapshot_when_the_note_changes_before_model_work(tmp_path):
    import json

    from app.kernel import recipe_runner
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
    from app.notes import note_helpers, note_store

    old_note = "# Old Lecture\n\n## 一、Basics\n\nOld body marker OLD-SNAPSHOT.\n"
    new_note = "# New Lecture\n\n## 一、Basics\n\nNew body marker NEW-EDIT.\n"
    (tmp_path / "note.md").write_text(old_note, encoding="utf-8")
    (tmp_path / ".note_version").write_text("1", encoding="utf-8")
    (tmp_path / "transcription.vtt").write_text(
        "WEBVTT\n\n00:00:05.000 --> 00:00:20.000\nToday we cover the basics of Markov chains.\n",
        encoding="utf-8",
    )
    prompts: list[str] = []
    edited: list[bool] = []

    def recording_files_triggering_edit(folder):
        if not edited:
            edited.append(True)
            note_store.save_note(
                "u",
                "t1",
                new_note,
                source="edit",
                expected_version=1,
                file_name="note.md",
                expected_file_name="note.md",
            )
        return []

    def complete(messages, model, effort, *, json_schema=None, **kwargs):
        prompts.append(messages[-1]["content"])
        if json_schema is not None:
            alignment = {"chapters": [{"id": 1, "ranges": [{"start": "00:00", "end": "00:20"}]}], "extra": []}
            return json.dumps(alignment), Usage(output_tokens=5)
        return "## 一、Basics\n\nOld body marker OLD-SNAPSHOT.\n\n> **[00:05] 老师强调**：重点。\n", Usage(output_tokens=7)

    updates: list[tuple] = []
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status", side_effect=lambda *a, **k: updates.append((a, k))),
        patch.object(enrichment_job.task_manager, "should_stop", return_value=False),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value=str(tmp_path)),
        patch.object(enrichment_job, "recording_files", side_effect=recording_files_triggering_edit),
        patch.object(note_helpers, "_use_object_storage", return_value=False),
        patch.object(note_helpers, "resolve_user_task_folder", return_value=str(tmp_path)),
        patch.object(note_helpers, "_get_task_lock", return_value=nullcontext()),
        patch.object(note_store, "named_lock", lambda _name, timeout=None: nullcontext()),
        patch.object(recipe_runner, "complete", side_effect=complete),
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    args, kwargs = updates[-1]
    assert args[1] == TaskStatus.FAILED
    assert "edited" in kwargs["error_message"]
    assert any(update_kwargs.get("current_step") == "backing_up" for _, update_kwargs in updates)
    assert prompts and all("NEW-EDIT" not in prompt for prompt in prompts)
    assert any("OLD-SNAPSHOT" in prompt for prompt in prompts)
    assert (tmp_path / "note.md").read_text(encoding="utf-8") == new_note
    head = get_artifact_store().head(workspace_for_task_folder(str(tmp_path)), "note.final", "note")
    assert head is not None and get_artifact_store().read_text(head) == new_note


def test_snapshot_and_checkpoint_run_inside_the_note_lock_before_model_work():
    events: list[str] = []
    enrich_kwargs: list[dict] = []

    @contextmanager
    def fake_lock(username, task_id):
        events.append("lock-enter")
        try:
            yield
        finally:
            events.append("lock-exit")

    def fake_read(username, task_id):
        assert events and events[-1] == "lock-enter"
        events.append("read")
        return CurrentNote("Lecture.md", "# old\n", 3)

    def fake_checkpoint(run, note_file, original, *, now=None):
        assert events[-1] == "read"
        assert original == "# old\n"
        events.append("checkpoint")

    def fake_enrich(run, note_file, *, original, save_note, **kwargs):
        assert events[-1] == "lock-exit"
        enrich_kwargs.append({"original": original, **kwargs})
        return EnrichResult(
            markdown="# enriched\n",
            manifest=EnrichManifest(
                job_id="enrich-1", status="completed", started_at="", model=run.options.model, language="中文",
                note_file=note_file, usage=Usage(output_tokens=10),
            ),
        )

    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status"),
        patch.object(enrichment_job.task_manager, "should_stop", return_value=False),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(enrichment_job.note_store, "note_lock", fake_lock),
        patch.object(enrichment_job.note_store, "read_current_note", side_effect=fake_read),
        patch.object(enrichment_job, "record_original", side_effect=fake_checkpoint),
        patch.object(enrichment_job, "recording_files", return_value=[]),
        patch.object(enrichment_job, "load_enrich_inputs"),
        patch.object(enrichment_job, "enrich_note", side_effect=fake_enrich),
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    assert events == ["lock-enter", "read", "checkpoint", "lock-exit"]
    assert enrich_kwargs[0]["original"] == "# old\n"
    assert enrich_kwargs[0]["checkpoint"] is False


def test_checkpoint_failure_fails_the_job_with_the_checkpoint_message():
    updates: list[tuple] = []
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status", side_effect=lambda *a, **k: updates.append((a, k))),
        patch.object(enrichment_job.task_manager, "should_stop", return_value=False),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(enrichment_job, "already_enriched", return_value=False),
        patch.object(enrichment_job, "load_enrich_inputs", return_value=SimpleNamespace(transcript_sha256="sha")),
        patch.object(enrichment_job.note_store, "read_current_note", return_value=CurrentNote("note.md", "# old\n", 1)),
        patch.object(
            enrichment_job,
            "record_original",
            side_effect=EnrichmentFailed("Could not record the note checkpoint before enrichment"),
        ),
    ):
        enrichment_job.run_note_enrichment("enrich-1")

    args, kwargs = updates[-1]
    assert args[1] == TaskStatus.FAILED
    assert kwargs["error_message"] == "Could not record the note checkpoint before enrichment"


def test_celery_dispatch_sends_enrich_note_with_a_fresh_run_id():
    with (
        patch("app.document_parsing.execution._note_execution_backend", return_value="celery"),
        patch("app.document_parsing.execution._celery_broker_configured", return_value=True),
        patch("app.document_parsing.execution._get_celery_app") as app,
        patch("app.document_parsing.execution.task_manager.get_task", return_value=None),
    ):
        dispatch_note_enrichment(task_id="enrich-1")
    app.return_value.send_task.assert_called_once()
    args, kwargs = app.return_value.send_task.call_args
    assert args == ("enrich_note",)
    assert kwargs["args"] == ["enrich-1"]
    assert kwargs["kwargs"] is None
    assert kwargs["task_id"] and kwargs["task_id"] != "enrich-1"


# --- redelivery after an interrupted worker ---------------------------------------------------


@pytest.fixture
def job_folder(configured_platform_provider):
    folder = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    folder.mkdir()
    note_store.save_note(OWNER.username, folder.name, NOTE, source="generate", file_name="note.md")
    assert UniversalFileHandler.write_file(str(folder / "transcription.vtt"), VTT)
    assert UniversalFileHandler.write_file(
        str(folder / "slides_img" / "all_pages.json"),
        json.dumps({f"ab1234c5_{p:03d}": {"detailed_markdown": f"# Slide {p}\n\nslide {p} text"} for p in (3, 4)}),
    )
    yield folder
    shutil.rmtree(folder, ignore_errors=True)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(folder))])


@pytest.fixture
def model(monkeypatch):
    fake = FakeLLM(ALIGNMENT)
    monkeypatch.setattr(recipe_runner, "complete", fake)
    return fake


@pytest.fixture
def enrichment_dispatch(monkeypatch):
    launch = Mock(side_effect=lambda task_id: execution.start_run("lambda", task_id))
    monkeypatch.setattr(operations, "dispatch_note_enrichment", launch)
    return launch


def _start_job(folder: Path, *, force: bool = False) -> str:
    payload = {"operation": "note.enrich", "input": {"task_id": folder.name, "force": force}}
    return execute_operation("job.start", payload, CALLER).job_id


def _body(folder: Path) -> str:
    return UniversalFileHandler.read_current_file(str(folder / "note.md"))


def _pending(folder: Path) -> str | None:
    return UniversalFileHandler.read_current_file(str(folder / "note_parts" / "enrich.pending.json"))


def _manifest(folder: Path) -> dict:
    return json.loads(UniversalFileHandler.read_current_file(str(folder / "note_parts" / "enrich.json")))


@contextmanager
def _kill_at(point: str):
    if point == "before_save":
        with patch.object(note_store, "save_note", side_effect=WorkerKilled()):
            yield
        return
    if point == "after_save":
        with patch.object(pipeline, "write_manifest", side_effect=WorkerKilled()):
            yield
        return
    if point == "after_manifest":
        real_update = task_manager.update_task_status

        def update(*args, **kwargs):
            status = args[1] if len(args) > 1 else kwargs.get("status")
            if status == TaskStatus.COMPLETED:
                raise WorkerKilled()
            return real_update(*args, **kwargs)

        with patch.object(task_manager, "update_task_status", side_effect=update):
            yield
        return
    raise AssertionError(f"Unknown interruption point: {point}")


def _assert_completed_result(task: Task, folder: Path) -> None:
    assert task.status == TaskStatus.COMPLETED
    result = task.result
    assert result["message"] == "Note enriched with the recording"
    assert result["task_folder"] == folder.name
    assert result["note_file"] == "note.md"
    assert result["version"] == 2
    enrich = result["enrich"]
    assert [c["title"] for c in enrich["chapters"]] == ["一、Markov 基础", "二、Poisson 分布"]
    assert [c["status"] for c in enrich["chapters"]] == ["enriched", "enriched"]
    assert enrich["extra"] == "enriched"
    assert enrich["recording_task_id"] is None
    assert enrich["recording_files"] == []
    assert enrich["model"] == task.model
    assert enrich["usage"]["output_tokens"] > 0


@pytest.mark.parametrize(
    ("point", "force"),
    [("before_save", False), ("after_save", False), ("after_manifest", False), ("after_save", True)],
)
def test_redelivery_after_an_interruption_finishes_without_another_model_call(
    point, force, job_folder, model, enrichment_dispatch
):
    job_id = _start_job(job_folder, force=force)
    with _kill_at(point), pytest.raises(WorkerKilled):
        enrichment_job.run_note_enrichment(job_id)

    assert task_manager.get_task(job_id).status == TaskStatus.PROCESSING
    assert Counter(model.calls) == EXPECTED_CALLS
    assert _pending(job_folder) is not None

    enrichment_job.run_note_enrichment(job_id)

    task = task_manager.get_task(job_id)
    _assert_completed_result(task, job_folder)
    assert Counter(model.calls) == EXPECTED_CALLS
    body = _body(job_folder)
    assert body.count("老师强调") == 2
    assert body.count("项目截止日期改到第 10 周") == 1
    manifest = _manifest(job_folder)
    assert manifest["status"] == "completed" and manifest["job_id"] == job_id
    assert _pending(job_folder) is None


def test_redelivery_after_a_user_edit_keeps_the_edit_and_completes(job_folder, model, enrichment_dispatch):
    job_id = _start_job(job_folder)
    with _kill_at("after_save"), pytest.raises(WorkerKilled):
        enrichment_job.run_note_enrichment(job_id)

    edited = "# My edit\n"
    note_store.save_note(OWNER.username, job_folder.name, edited, source="edit", expected_version=2)
    enrichment_job.run_note_enrichment(job_id)

    task = task_manager.get_task(job_id)
    _assert_completed_result(task, job_folder)
    assert _body(job_folder) == edited
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 3
    assert Counter(model.calls) == EXPECTED_CALLS
    assert _manifest(job_folder)["status"] == "completed"
    assert _pending(job_folder) is None


def test_redelivery_of_a_timed_out_task_keeps_the_status_without_model_calls(
    job_folder, model, enrichment_dispatch
):
    job_id = _start_job(job_folder)
    task_manager.update_task_status(job_id, TaskStatus.TIMED_OUT, error_message="Timed out")

    enrichment_job.run_note_enrichment(job_id)

    task = task_manager.get_task(job_id)
    assert task.status == TaskStatus.TIMED_OUT
    assert task.error_message == "Timed out"
    assert model.calls == []
    assert _body(job_folder) == NOTE


def test_a_failed_pending_read_fails_the_job_without_running_the_model():
    fake = Mock()
    updates: list[tuple] = []
    with (
        patch.object(enrichment_job.task_manager, "get_task", return_value=_task()),
        patch.object(enrichment_job.task_manager, "update_task_status", side_effect=lambda *a, **k: updates.append((a, k))),
        patch.object(enrichment_job, "get_username_by_clerk_id", return_value="u"),
        patch.object(enrichment_job, "resolve_user_task_folder", return_value="/data/users/u/tasks/t1"),
        patch.object(
            UniversalFileHandler,
            "read_current_file",
            side_effect=StorageReadError("Could not read enrich.pending.json; try again later"),
        ),
        patch.object(enrichment_job, "enrich_note", fake),
    ):
        enrichment_job.run_note_enrichment("enrich-1")
    assert updates[-1][0][1] == TaskStatus.FAILED
    assert "Could not read enrich.pending.json" in updates[-1][1]["error_message"]
    fake.assert_not_called()


# --- a new task after the worker stopped -------------------------------------------------------


def _timed_out_after_kill(folder: Path, point: str) -> str:
    job_id = _start_job(folder)
    with _kill_at(point), pytest.raises(WorkerKilled):
        enrichment_job.run_note_enrichment(job_id)
    task_manager.update_task_status(job_id, TaskStatus.TIMED_OUT, error_message="Timed out")
    return job_id


def test_a_new_job_after_write_back_keeps_the_note_and_makes_no_model_call(
    job_folder, model, enrichment_dispatch
):
    _timed_out_after_kill(job_folder, "after_save")

    job_id = _start_job(job_folder)
    enrichment_job.run_note_enrichment(job_id)

    _assert_completed_result(task_manager.get_task(job_id), job_folder)
    assert Counter(model.calls) == EXPECTED_CALLS
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 2
    assert _body(job_folder).count("老师强调") == 2
    manifest = _manifest(job_folder)
    assert manifest["status"] == "completed" and manifest["job_id"] == job_id
    assert _pending(job_folder) is None


def test_a_new_job_after_write_back_keeps_a_later_user_edit(job_folder, model, enrichment_dispatch):
    _timed_out_after_kill(job_folder, "after_save")
    edited = "# My edit\n"
    note_store.save_note(OWNER.username, job_folder.name, edited, source="edit", expected_version=2)

    job_id = _start_job(job_folder)
    enrichment_job.run_note_enrichment(job_id)

    _assert_completed_result(task_manager.get_task(job_id), job_folder)
    assert _body(job_folder) == edited
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 3
    assert Counter(model.calls) == EXPECTED_CALLS
    assert _manifest(job_folder)["job_id"] == job_id
    assert _pending(job_folder) is None


def test_a_new_job_before_write_back_saves_the_paid_note_once(job_folder, model, enrichment_dispatch):
    _timed_out_after_kill(job_folder, "before_save")
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 1
    expected_versions: list[int] = []
    real_save = note_store.save_note

    def tracked_save(*args, **kwargs):
        expected_versions.append(kwargs["expected_version"])
        return real_save(*args, **kwargs)

    with patch.object(note_store, "save_note", side_effect=tracked_save):
        job_id = _start_job(job_folder)
        enrichment_job.run_note_enrichment(job_id)

    _assert_completed_result(task_manager.get_task(job_id), job_folder)
    assert expected_versions == [1]
    assert Counter(model.calls) == EXPECTED_CALLS
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 2
    assert _body(job_folder).count("老师强调") == 2
    assert _manifest(job_folder)["job_id"] == job_id
    assert _pending(job_folder) is None


def test_a_new_job_before_write_back_re_enriches_a_changed_note(job_folder, model, enrichment_dispatch):
    _timed_out_after_kill(job_folder, "before_save")
    edited = NOTE.replace("Intro paragraph before any chapter.", "Intro paragraph edited by the user.")
    note_store.save_note(OWNER.username, job_folder.name, edited, source="edit", expected_version=1)

    job_id = _start_job(job_folder)
    enrichment_job.run_note_enrichment(job_id)

    task = task_manager.get_task(job_id)
    assert task.status == TaskStatus.COMPLETED
    assert task.result["version"] == 3
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 3
    assert Counter(model.calls) == EXPECTED_CALLS
    body = _body(job_folder)
    assert "Intro paragraph edited by the user." in body
    assert body.count("老师强调") == 2
    manifest = _manifest(job_folder)
    assert manifest["status"] == "completed" and manifest["job_id"] == job_id
    assert manifest["usage"]["output_tokens"] == 0
    assert _pending(job_folder) is None


def test_a_forced_new_job_re_enriches_instead_of_reusing_the_pending_note(
    job_folder, model, enrichment_dispatch
):
    _timed_out_after_kill(job_folder, "before_save")

    job_id = _start_job(job_folder, force=True)
    enrichment_job.run_note_enrichment(job_id)

    task = task_manager.get_task(job_id)
    assert task.status == TaskStatus.COMPLETED
    assert task.result["version"] == 2
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 2
    assert Counter(model.calls) == EXPECTED_CALLS
    manifest = _manifest(job_folder)
    assert manifest["status"] == "completed" and manifest["job_id"] == job_id
    assert manifest["usage"]["output_tokens"] == 0
    assert _pending(job_folder) is None


def test_a_new_job_with_a_different_recording_re_enriches(job_folder, model, enrichment_dispatch):
    _timed_out_after_kill(job_folder, "before_save")
    new_vtt = (
        VTT.replace("Today we talk about Markov chains", "Today we review Markov chains")
        .replace("This memoryless property", "This key property")
        .replace("Poisson counts arrivals", "Poisson counts new arrivals")
        .replace("Admin: the project deadline", "Admin: the new project deadline")
    )
    record_json_artifact(
        str(job_folder), "recording.transcript", "transcript", {"format": "vtt", "content": new_vtt}
    )

    job_id = _start_job(job_folder)
    enrichment_job.run_note_enrichment(job_id)

    _assert_completed_result(task_manager.get_task(job_id), job_folder)
    assert Counter(model.calls) == EXPECTED_CALLS + EXPECTED_CALLS
    assert note_helpers._get_note_version(OWNER.username, job_folder.name, strict=True) == 2
    manifest = _manifest(job_folder)
    assert manifest["job_id"] == job_id
    assert manifest["transcript_sha256"] == hashlib.sha256(new_vtt.encode()).hexdigest()
    assert _pending(job_folder) is None
