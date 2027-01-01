"""Exercise paid note steps through job.start, a real execution record and the synchronous worker."""

import json
import shutil
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Barrier
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from sqlmodel import Session, select

from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.core.db_models import LLMProviderConfig, TaskJob
from app.document_parsing import execution
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, input_lineage_of, record_json_artifact, workspace_for_task_folder
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.llm.endpoint_config_service import DispatchSelectionError
from app.note_generation import step_jobs
from app.note_generation.chaptered import pipeline, writer
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered.models import ChapterResult, Usage
from app.note_generation.step_inputs import load_note_sources, load_outline_head
from app.persistence.locking import NamedLockTimeout
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller(OWNER, frozenset({"*"}), writer_type="run", writer_id="agent", run_id="run-1")
# The outline repair stage folds a short lecture into a single chapter.
PAGES = {f"p{i:02d}": f"# Page {i}" for i in range(1, 17)}
OUTLINE = json.dumps(
    {
        "lecture_title": "Lecture",
        "summary": "Introduction",
        "glossary": [],
        "skipped_keys": [],
        "chapters": [
            {
                "title": f"Part {i}",
                "summary": "Study",
                "slide_keys": list(PAGES)[(i - 1) * 8 : i * 8],
                "max_chars": 2000,
                "time_start": None,
                "time_end": None,
                "refers_to": [],
            }
            for i in (1, 2)
        ],
    }
)


@pytest.fixture
def folder(configured_platform_provider):
    path = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    path.mkdir()
    UniversalFileHandler.write_checkpoint(str(path / "pdf_manifest.json"), "{}")
    yield path
    shutil.rmtree(path)
    get_artifact_store().delete_workspaces([workspace_for_task_folder(str(path))])


@pytest.fixture
def note(folder):
    record_json_artifact(str(folder), "slides.page_analysis", "deck", PAGES)
    return folder


@pytest.fixture(autouse=True)
def dispatch(monkeypatch):
    launch = Mock(side_effect=lambda task_id: execution.start_run("lambda", task_id))
    monkeypatch.setattr(step_jobs, "dispatch_note_step", launch)
    return launch


@pytest.fixture(autouse=True)
def models(monkeypatch):
    calls = Mock()
    calls.plan.return_value = (OUTLINE, Usage(input_tokens=27))
    calls.write.return_value = {"final_text": "## Chapter\nContent", "usage": {"input_tokens": 31}}
    calls.env.return_value = {}
    monkeypatch.setattr(recipe_runner, "complete", calls.plan)
    monkeypatch.setattr(recipe_runner, "run_agent_stream", calls.write)

    def agent_env(self):
        return calls.env(task_id=self.options.task_id)

    monkeypatch.setattr(recipe_runner.RecipeRun, "agent_env", agent_env)
    return calls


def _start(note, chapter_id=None, caller=CALLER, **params):
    name = "note.plan_outline"
    if chapter_id is not None:
        name = "note.write_chapter"
        params["chapter_id"] = chapter_id
    handle = execute_operation("job.start", {"operation": name, "input": {"task_id": note.name, **params}}, caller)
    assert handle.status == "pending"
    return handle.job_id


def _run(note, chapter_id=None, *, expected=TaskStatus.COMPLETED, **params):
    job_id = _start(note, chapter_id, **params)
    step_jobs.run_note_step(job_id)
    task = task_manager.get_task(job_id)
    assert task.status == expected, task.error_message
    return task


def _head(note, kind, key):
    return get_artifact_store().head(workspace_for_task_folder(str(note)), kind, key)


def _check_step(task, head, tokens, *, reused=False):
    result = task.result["step"]
    assert result["artifact"] == {"kind": head.kind, "key": head.key, "version": head.version}
    assert result["reused"] is reused
    assert result["usage"]["input_tokens"] == tokens
    assert task.progress == 100
    if not reused:
        group = task.result["operation"]["group_id"]
        writes = get_artifact_store().list_group_checkpoints(head.workspace, group)
        checkpoint = next(record for record in writes if record.artifact_id == head.id)
        assert (checkpoint.writer_type, checkpoint.writer_id, checkpoint.run_id) == ("run", "agent", "run-1")


def test_plan_then_write_two_chapters_and_merge(note, models):
    task = _run(note)
    assert task.type == TaskType.NOTE_STEP and task.short_id == note.name
    assert task.result["workflow"] == {
        "task_folder": note.name,
        "step": "outline",
        "input": {
            "model": "gpt-4o-mini",
            "language": "中文",
            "provider": "builtin",
            "effort": "medium",
            "chapter_id": None,
            "regenerate": False,
        },
    }
    assert models.plan.call_args.kwargs["task_id"] == task.id
    source = _head(note, "slides.page_analysis", "deck")
    index = _head(note, "note.source_index", "source_index")
    planned = _head(note, "note.outline", "outline")
    assert index.input_lineage == input_lineage_of(source)
    assert planned.input_lineage == input_lineage_of(source, index)
    _check_step(task, planned, 27)
    for chapter_id in (1, 2):
        chapter = _run(note, chapter_id)
        assert models.env.call_args.kwargs["task_id"] == chapter.id
        head = _head(note, "note.chapter", f"ch_{chapter_id:02d}")
        assert head.input_lineage == input_lineage_of(planned, source)
        _check_step(chapter, head, 31)
    merged = execute_operation("note.merge", {"task_id": note.name}, CALLER)
    assert merged.stale_chapters == [] and merged.markdown.count("Content") == 2
    assert not (note / "note.md").exists()
    assert not UniversalFileHandler.list_tree(str(note / ".note_steps"))


def test_visibility_scope_and_required_inputs(folder, dispatch):
    def denied(status, *args, **kwargs):
        with pytest.raises(OperationError) as error:
            _start(folder, *args, **kwargs)
        assert error.value.status_code == status

    denied(403, caller=OperationCaller(OWNER, frozenset({"jobs:run", "notes:read"})))
    denied(404, caller=OperationCaller.session(CurrentUser(username="other", clerk_user_id="other", role="user")))
    denied(409)
    denied(422, effort="unknown")
    denied(422, 0)
    record_json_artifact(str(folder), "slides.page_analysis", "deck", PAGES)
    denied(409, 1)
    dispatch.assert_not_called()
    _run(folder)
    denied(404, 3)
    assert dispatch.call_count == 1


@pytest.mark.parametrize("chapter_id", [None, 1])
def test_reuse_and_regenerate(note, models, chapter_id):
    if chapter_id:
        _run(note)
    model = models.write if chapter_id else models.plan
    first = _run(note, chapter_id)
    repeated = _run(note, chapter_id)
    assert repeated.result["step"]["artifact"] == first.result["step"]["artifact"]
    assert repeated.result["step"]["reused"] and repeated.result["step"]["usage"] == Usage().model_dump()
    assert model.call_count == 1
    regenerated = _run(note, chapter_id, regenerate=True)
    assert not regenerated.result["step"]["reused"]
    step_jobs.run_note_step(regenerated.id)
    assert model.call_count == 2


@pytest.mark.parametrize("chapter_id", [None, 1])
def test_cancel_inside_paid_call_preserves_previous_output_and_retry_adopts_draft(note, models, chapter_id):
    _run(note)
    if chapter_id:
        _run(note, chapter_id)
    job_id = _start(note, chapter_id, regenerate=True)
    model = models.write if chapter_id else models.plan
    kind, key, filename = (
        ("note.chapter", "ch_01", "ch_01.md") if chapter_id else ("note.outline", "outline", "outline.json")
    )
    old_head = _head(note, kind, key)
    part = str(note / "note_parts" / filename)
    old_text = UniversalFileHandler.read_current_file(part)
    UniversalFileHandler.write_checkpoint(str(note / "note.md"), "My note")

    def cancel(*args, **kwargs):
        execute_operation("job.cancel", {"job_id": job_id}, CALLER)
        if chapter_id:
            return {"final_text": "## Updated"}
        return OUTLINE.replace("Lecture", "Updated"), Usage()

    model.side_effect = cancel
    with pytest.raises(writer.GenerationCancelled):
        step_jobs.run_note_step(job_id)
    assert task_manager.get_task(job_id).status == TaskStatus.CANCELLED
    assert _head(note, kind, key) == old_head
    assert UniversalFileHandler.read_current_file(part) == old_text
    assert UniversalFileHandler.read_current_file(str(note / "note.md")) == "My note"
    assert UniversalFileHandler.list_tree(str(note / ".note_steps" / key))
    model.side_effect = None
    retried = _run(note, chapter_id, regenerate=True)
    _check_step(retried, _head(note, kind, key), 0, reused=True)
    assert "Updated" in UniversalFileHandler.read_current_file(part)
    assert model.call_count == 2
    assert not UniversalFileHandler.list_tree(str(note / ".note_steps" / key))


@pytest.mark.parametrize("chapter_id", [None, 1])
def test_retry_publishes_a_committed_result_without_paying_again(note, models, chapter_id):
    if chapter_id:
        _run(note)
    model = models.write if chapter_id else models.plan
    kind, key = ("note.chapter", "ch_01") if chapter_id else ("note.outline", "outline")
    part = str(note / "note_parts" / ("ch_01.md" if chapter_id else "outline.json"))
    write = UniversalFileHandler.write_checkpoints

    def publish(files):
        if part in files:
            raise OSError("interrupted")
        write(files)

    with patch.object(UniversalFileHandler, "write_checkpoints", side_effect=publish):
        failed = _run(note, chapter_id, expected=TaskStatus.FAILED)
    assert failed.error_message == "interrupted"
    committed = _head(note, kind, key)
    assert committed is not None
    draft = note / ".note_steps" / key
    original = UniversalFileHandler.read_current_file(str(draft / Path(part).name))
    assert original
    assert UniversalFileHandler.read_current_file(part) is None
    retried = _run(note, chapter_id)
    head = _head(note, kind, key)
    _check_step(retried, head, 0, reused=True)
    assert head == committed
    assert UniversalFileHandler.read_current_file(part) == original
    assert model.call_count == 1
    assert not UniversalFileHandler.list_tree(str(draft))


@pytest.mark.parametrize("chapter_id", [None, 1])
def test_failed_part_write_restores_previous_head(note, models, chapter_id):
    _run(note)
    if chapter_id:
        _run(note, chapter_id)
    kind, key = ("note.chapter", "ch_01") if chapter_id else ("note.outline", "outline")
    old = _head(note, kind, key)
    models.write.return_value = {"final_text": "## Changed"}
    models.plan.return_value = (OUTLINE.replace("Lecture", "Changed"), Usage())
    write = UniversalFileHandler.write_checkpoints
    part = note / "note_parts" / ("ch_01.md" if chapter_id else "outline.json")
    before = part.read_text()

    def fail_parts(files):
        write(files)
        if "Changed" in files.get(str(part), ""):
            assert "Changed" in get_artifact_store().read_text(_head(note, kind, key))
            raise OSError("write failed")

    with patch.object(UniversalFileHandler, "write_checkpoints", side_effect=fail_parts):
        failed = _run(note, chapter_id, regenerate=True, expected=TaskStatus.FAILED)
    assert failed.error_message == "write failed"
    assert part.read_text() == before
    restored = _head(note, kind, key)
    assert restored.version > old.version
    assert restored.input_lineage == old.input_lineage
    assert get_artifact_store().read_text(restored) == get_artifact_store().read_text(old)


def test_outline_fallback_preserves_previous_plan(note, models):
    _run(note)
    old = load_outline_head(str(note))
    models.plan.return_value = ("invalid", Usage())
    failed = _run(note, regenerate=True, expected=TaskStatus.FAILED)
    assert "note.outline_skeleton" in failed.error_message
    assert old == load_outline_head(str(note))
    models.plan.return_value = (OUTLINE, Usage())
    assert not _run(note, regenerate=True).result["step"]["reused"]
    assert models.plan.call_count == 4


def test_chapter_model_failure_keeps_existing_chapter_and_retries_once(note, models):
    _run(note)
    _run(note, 1)
    old = _head(note, "note.chapter", "ch_01")
    models.write.side_effect = AgentBridgeError("model failed")
    failed = _run(note, 1, regenerate=True, expected=TaskStatus.FAILED)
    assert failed.error_message == "model failed"
    assert _head(note, "note.chapter", "ch_01") == old
    models.write.side_effect = None
    assert not _run(note, 1, regenerate=True).result["step"]["reused"]
    assert models.write.call_count == 3


@pytest.mark.parametrize("chapter_id", [None, 1])
def test_changed_outline_wins_over_inflight_result(note, models, chapter_id):
    _run(note)
    _run(note, 1)
    previous = _head(note, "note.chapter", "ch_01")
    before, head = load_outline_head(str(note))
    model = models.write if chapter_id else models.plan

    def edit(*args, **kwargs):
        changed = before.model_copy(update={"lecture_title": "Edited"})
        record_json_artifact(str(note), head.kind, head.key, changed.model_dump(mode="json"))
        return model.return_value

    model.side_effect = edit
    failed = _run(note, chapter_id, regenerate=True, expected=TaskStatus.FAILED)
    assert "outline changed" in failed.error_message
    assert load_outline_head(str(note))[0].lecture_title == "Edited"
    assert _head(note, "note.chapter", "ch_01") == previous


def test_simultaneous_starts_serialize_only_conflicting_steps(note, dispatch):
    _run(note)
    dispatch.reset_mock()
    barrier = Barrier(2, timeout=10)

    def submit():
        barrier.wait()
        try:
            return _start(note, 1)
        except OperationError as exc:
            assert exc.status_code == 409
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [pool.submit(submit) for _ in range(2)]
        results = [attempt.result() for attempt in attempts]
    dispatch.assert_called_once()
    assert set(results) == {None, dispatch.call_args.kwargs["task_id"]}
    _start(note, 2)
    with pytest.raises(OperationError) as blocked:
        _start(note)
    assert blocked.value.status_code == 409
    assert dispatch.call_count == 2


def test_two_chapter_jobs_run_in_parallel_and_pay_for_each_chapter(note, models):
    _run(note)
    models.write.reset_mock()
    entered = Barrier(2, timeout=15)

    def write(payload, *args, **kwargs):
        entered.wait()
        return {"final_text": "## Chapter\n\ncontent", "usage": {"input_tokens": 11}}

    models.write.side_effect = write
    first = _start(note, 1)
    second = _start(note, 2)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(step_jobs.run_note_step, job_id) for job_id in (first, second)]
        for future in futures:
            future.result()
    assert task_manager.get_task(first).status == TaskStatus.COMPLETED
    assert task_manager.get_task(second).status == TaskStatus.COMPLETED
    assert models.write.call_count == 2
    store = get_artifact_store()
    assert store.read_text(_head(note, "note.chapter", "ch_01")) == "## Chapter\n\ncontent"
    assert store.read_text(_head(note, "note.chapter", "ch_02")) == "## Chapter\n\ncontent"


def test_other_active_work_and_lock_timeout_block_dispatch(note, dispatch):
    _run(note)
    dispatch.reset_mock()
    for kind in (TaskType.SLIDES, TaskType.RECORDING, TaskType.NOTE_ENRICHMENT, TaskType.NOTE_GENERATION):
        task = task_manager.create_task(kind, "model", "input", OWNER.clerk_user_id, short_id=note.name)
        with pytest.raises(OperationError) as conflict:
            _start(note, 1)
        assert conflict.value.status_code == 409
        status = TaskStatus.AWAITING_OUTLINE_REVIEW if kind == TaskType.NOTE_GENERATION else TaskStatus.COMPLETED
        assert task_manager.update_task_status(task.id, status)
    with patch.object(step_jobs, "named_lock", side_effect=NamedLockTimeout("busy")):
        with pytest.raises(OperationError) as busy:
            _start(note)
        assert busy.value.status_code == 409
    pending = _start(note)
    with pytest.raises(OperationError) as blocked:
        _start(note, 1)
    assert blocked.value.status_code == 409
    dispatch.assert_called_once_with(task_id=pending)


def test_dispatch_failure_then_stale_worker_releases_slot_and_stops_before_saving(note, dispatch, models):
    launch = dispatch.side_effect
    dispatch.side_effect = RuntimeError("dispatch failed")
    with pytest.raises(OperationError) as error:
        _start(note)
    assert error.value.status_code == 500
    failed = task_manager.get_task(dispatch.call_args.kwargs["task_id"])
    assert failed.status == TaskStatus.FAILED and failed.error_message == "dispatch failed"
    dispatch.side_effect = launch
    old = _start(note)
    retries = []

    def expire(*args, **kwargs):
        with Session(engine) as session:
            job = session.get(TaskJob, old)
            job.updated_at -= timedelta(hours=2)
            session.commit()
        retries.append(_start(note))
        return models.plan.return_value

    models.plan.side_effect = expire
    with pytest.raises(writer.GenerationCancelled):
        step_jobs.run_note_step(old)
    timed_out = task_manager.get_task(old)
    assert timed_out.status == TaskStatus.TIMED_OUT and "interrupted" in timed_out.error_message
    assert _head(note, "note.outline", "outline") is None
    step_jobs.run_note_step(retries[0])
    assert task_manager.get_task(retries[0]).status == TaskStatus.COMPLETED
    assert models.plan.call_count == 1


class _WorkerKilled(BaseException):
    """The worker process dies after the paid chapter draft is saved."""


def test_a_worker_killed_before_saving_retries_with_the_draft_without_paying_again(note, models):
    _run(note)
    job_id = _start(note, 1)
    with patch.object(writer, "save_chapter", side_effect=_WorkerKilled), pytest.raises(_WorkerKilled):
        step_jobs.run_note_step(job_id)
    assert models.write.call_count == 1
    draft_dir = note / ".note_steps" / "ch_01"
    assert UniversalFileHandler.list_tree(str(draft_dir))
    with Session(engine) as session:
        job = session.get(TaskJob, job_id)
        job.updated_at -= timedelta(hours=2)
        session.commit()

    retried = _run(note, 1)

    _check_step(retried, _head(note, "note.chapter", "ch_01"), 0, reused=True)
    assert models.write.call_count == 1
    assert not UniversalFileHandler.list_tree(str(draft_dir))


def test_prune_preserves_unregistered_chapter_text_as_artifact(note):
    # A source head marks a live note, so the legacy scanner skips its unregistered chapter.
    record_json_artifact(str(note), "source.slides.pdf", "slides.pdf", {})
    path = str(note / "note_parts" / "ch_03.md")
    UniversalFileHandler.write_checkpoint(path, "## My third chapter")
    _run(note)
    assert UniversalFileHandler.read_current_file(path) is None
    assert get_artifact_store().read_text(_head(note, "note.chapter", "ch_03")) == "## My third chapter"


def test_pipeline_checkpoints_and_saved_settings_are_reusable(note, models):
    folder = str(note)
    sources = load_note_sources(folder)
    settings = {"models": {"writer": "gpt-6-luna"}, "language": "English"}
    UniversalFileHandler.write_checkpoint(str(note / "note_parts" / "run.json"), json.dumps(settings))
    plan = pipeline.plan_outline(
        folder,
        "gpt-6-luna",
        language="English",
        lecture_name=note.name,
        index=sources.index(folder),
        texts=sources.texts,
        aliases=sources.aliases,
    )
    options = recipe_runner.RunOptions(
        model="gpt-6-luna",
        effort="medium",
        endpoint=None,
        clerk_user_id=OWNER.clerk_user_id,
        retry_wait=0,
    )
    kept = {
        chapter.id: ("", ChapterResult(chapter_id=chapter.id, status="done", chars=0, model="gpt-6-luna", input_sha256=""))
        for chapter in plan.outline.chapters[1:]
    }
    inputs = chaptered_recipe.NoteInputs(
        index=plan.index,
        texts=plan.texts,
        aliases=plan.aliases or {},
        language="English",
        reuse=True,
        kept=kept,
    )
    with pipeline.note_run(folder, options) as run:
        run.execute(inputs, given={"outline": plan.outline}, until="chapters")
    original = _head(note, "note.outline", "outline")
    assert _run(note).result["step"]["reused"]
    assert _head(note, "note.outline", "outline") == original
    assert _run(note, 1).result["step"]["reused"]
    assert models.plan.call_count == models.write.call_count == 1


def test_reuse_refreshes_lineage_once_after_identical_source_replacement(note, models):
    pages = {k: {"detailed_markdown": v, "width": 800} for k, v in PAGES.items()}
    _run(note)
    _run(note, 1)
    old_chapter = _head(note, "note.chapter", "ch_01")
    previous = _head(note, "slides.page_analysis", "deck")
    source = record_json_artifact(str(note), previous.kind, previous.key, pages)
    assert source.version > previous.version

    planned = _run(note)
    written = _run(note, 1)
    index = _head(note, "note.source_index", "source_index")
    outline = _head(note, "note.outline", "outline")
    chapter = _head(note, "note.chapter", "ch_01")
    assert index.input_lineage == input_lineage_of(source)
    assert outline.input_lineage == input_lineage_of(source, index)
    assert chapter.input_lineage == input_lineage_of(outline, source)
    assert chapter.version == old_chapter.version + 1
    _check_step(planned, outline, 0, reused=True)
    _check_step(written, chapter, 0, reused=True)
    assert models.plan.call_count == models.write.call_count == 1


def test_lineage_pins_sources_read_before_generation(note, models):
    source = _head(note, "slides.page_analysis", "deck")

    def replace_source(*args, **kwargs):
        record_json_artifact(str(note), source.kind, source.key, {"p01": "Changed"})
        return models.plan.return_value

    models.plan.side_effect = replace_source
    _run(note)
    index = _head(note, "note.source_index", "source_index")
    assert index.input_lineage == input_lineage_of(source)
    assert _head(note, "note.outline", "outline").input_lineage == input_lineage_of(source, index)
    assert _head(note, source.kind, source.key).version > source.version


def test_running_agent_tolerates_transient_task_store_read_failures(note, models, monkeypatch):
    _run(note)
    models.write.reset_mock()
    job_id = _start(note, 1, regenerate=True)
    original_get_task = task_manager.get_task
    active, failed = threading.Event(), threading.Event()

    def flaky_get_task(task_id, *, strict=False):
        if active.is_set() and not failed.is_set():
            failed.set()
            raise RuntimeError("task store unavailable")
        return original_get_task(task_id, strict=strict)

    def slow_write(payload, *args, **kwargs):
        active.set()
        assert failed.wait(10), "the running call never polled the task store"
        return {"final_text": "## Chapter\n\nContent", "usage": {"input_tokens": 31}}

    monkeypatch.setattr(task_manager, "get_task", flaky_get_task)
    models.write.side_effect = slow_write
    step_jobs.run_note_step(job_id)

    task = task_manager.get_task(job_id)
    assert task.status == TaskStatus.COMPLETED
    assert models.write.call_count == 1
    assert get_artifact_store().read_text(_head(note, "note.chapter", "ch_01")) == "## Chapter\n\nContent"


@pytest.mark.parametrize(
    "age",
    [timedelta(seconds=90), timedelta(hours=25)],
    ids=["just-lost", "outside-the-recovery-window"],
)
def test_a_lost_enrichment_does_not_block_a_note_step(note, dispatch, monkeypatch, age):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    lost = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT,
        model="gpt-6-luna",
        original_filename=f"Note enrichment for {note.name}",
        clerk_user_id=OWNER.clerk_user_id,
        short_id=note.name,
        result={
            "workflow": {"task_folder": note.name, "model": "gpt-6-luna"},
            "execution": {"backend": "celery", "run_id": "lost-enrichment"},
        },
    )
    task_manager.update_task_status(lost.id, TaskStatus.PROCESSING)
    when = datetime.now(UTC) - age
    with Session(engine) as session:
        row = session.get(TaskJob, lost.id)
        assert row is not None
        row.created_at = when.replace(tzinfo=None)
        row.updated_at = when.replace(tzinfo=None)
        session.add(row)
        session.commit()
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(run_liveness, "_postgres_started_at", lambda: datetime.now(UTC) - timedelta(hours=1))
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    try:
        done = _run(note)

        assert done.type is TaskType.NOTE_STEP
        assert dispatch.call_count == 1
        settled = task_manager.get_task(lost.id)
        assert settled.status == TaskStatus.TIMED_OUT
        assert settled.error_message == run_liveness.LOST_RUN_MESSAGE
    finally:
        with Session(engine) as session:
            row = session.get(TaskJob, lost.id)
            if row is not None:
                session.delete(row)
            session.commit()


def _writer_task(note, model: str, provider: str) -> None:
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=model,
        original_filename="slides.pdf",
        clerk_user_id=OWNER.clerk_user_id,
        short_id=note.name,
        result={"note_selection": {"model": model, "provider": provider}},
    )
    task_manager.update_task_status(task.id, TaskStatus.COMPLETED)


def _remove_endpoints(*endpoint_ids: str) -> None:
    with Session(engine) as session:
        rows = session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == OWNER.clerk_user_id,
                LLMProviderConfig.provider_id.in_(endpoint_ids),
            )
        ).all()
        for row in rows:
            session.delete(row)
        session.commit()


def test_note_step_omits_model_and_provider_to_the_writer_pair(note, self_hosted_edition, store_endpoint):
    store_endpoint(OWNER.clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
    store_endpoint(OWNER.clerk_user_id, "endpoint-b", is_active=False, model_ids=["shared-model"])
    _writer_task(note, "shared-model", "endpoint-b")
    try:
        task = _run(note)
        workflow_input = task.result["workflow"]["input"]
        assert (workflow_input["model"], workflow_input["provider"]) == ("shared-model", "endpoint-b")
    finally:
        _remove_endpoints("endpoint-a", "endpoint-b")


def test_note_step_uses_the_model_default_when_no_writer_record(note):
    job_id = _start(note)
    workflow_input = task_manager.get_task(job_id).result["workflow"]["input"]
    assert (workflow_input["model"], workflow_input["provider"]) == ("gpt-4o-mini", "builtin")


def test_note_step_without_a_usable_model_is_refused_before_creating_a_task(
    note, self_hosted_edition, monkeypatch, dispatch
):
    from app.llm import endpoint_config_service

    monkeypatch.setattr(endpoint_config_service, "list_endpoint_configs", lambda *_: [])
    before = set(task_manager.get_all_tasks(OWNER.clerk_user_id))
    with pytest.raises(DispatchSelectionError) as refused:
        _start(note)
    assert refused.value.code == "model_not_configured"
    assert set(task_manager.get_all_tasks(OWNER.clerk_user_id)) == before
    dispatch.assert_not_called()


def test_note_step_reports_a_disabled_writer_endpoint(note, self_hosted_edition, store_endpoint, dispatch):
    store_endpoint(OWNER.clerk_user_id, "endpoint-a", is_active=True, model_ids=["shared-model"])
    store_endpoint(
        OWNER.clerk_user_id, "endpoint-b", is_active=False, enabled=False, model_ids=["shared-model"]
    )
    _writer_task(note, "shared-model", "endpoint-b")
    before = set(task_manager.get_all_tasks(OWNER.clerk_user_id))
    try:
        with pytest.raises(DispatchSelectionError) as refused:
            _start(note)
        assert refused.value.code == "endpoint_disabled"
        assert "endpoint-b" in str(refused.value) and "disabled" in str(refused.value)
        assert set(task_manager.get_all_tasks(OWNER.clerk_user_id)) == before
        dispatch.assert_not_called()
    finally:
        _remove_endpoints("endpoint-a", "endpoint-b")

