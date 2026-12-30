"""Stepwise and streaming note generation when the database goes away during the finish."""

import json
import shutil
import threading
import time
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi import HTTPException
from sqlalchemy import event
from sqlalchemy.exc import OperationalError
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import note_routes
from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import recipe_runner
from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifacts import get_artifact_store, read_text_artifact, workspace_for_task_folder
from app.note_generation.chaptered.models import ChapterResult
from app.note_generation.stepwise.plan import RegeneratePlan, load_regeneration_context
from app.notes import note_helpers, note_store
from app.persistence import outage
from app.shared import path_helper, storage_utils
from app.shared.user_paths import get_user_app_dir
from tests.note_generation.test_chaptered_writer import TEXTS, StreamingFakeAgent, _outline
from tests.notes import test_stepwise_regenerate_api as regenerate_api
from tests.notes.test_stepwise_regenerate_api import CATALOG_URL, MODEL, _events, _plan, _post

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

created = regenerate_api.created


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    monkeypatch.setattr(storage_utils, "use_object_storage", lambda: False)


def _drained() -> bool:
    with outage._lock:
        return not outage._queue and (outage._worker is None or not outage._worker.is_alive())


def _wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


@pytest.fixture(autouse=True)
def fast_outage(monkeypatch):
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.01)
    assert _wait_for(_drained)
    yield
    assert _wait_for(_drained)


class _DatabaseOutage:
    def __init__(self) -> None:
        self.active = threading.Event()
        self.blocked_queries = 0

    def start(self) -> None:
        self.active.set()

    def stop(self) -> None:
        self.active.clear()


@pytest.fixture
def database_outage():
    state = _DatabaseOutage()

    def cut(conn, cursor, statement, parameters, context, executemany):
        if state.active.is_set():
            state.blocked_queries += 1
            raise OperationalError(
                statement, parameters, Exception("server closed the connection unexpectedly")
            )

    event.listen(engine, "before_cursor_execute", cut)
    try:
        yield state
    finally:
        state.stop()
        try:
            _wait_for(_drained, timeout=10.0)
        finally:
            event.remove(engine, "before_cursor_execute", cut)


def _make_note_folder(folder: Path) -> Path:
    (folder / "slides_img").mkdir(parents=True)
    (folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
    )
    parts = folder / "note_parts"
    parts.mkdir()
    (parts / "outline.json").write_text(_outline().model_dump_json(), encoding="utf-8")
    for cid, markdown in {1: "## Intro\n\nold intro", 2: "## Graphs\n\nold graphs"}.items():
        (parts / f"ch_{cid:02d}.md").write_text(markdown, encoding="utf-8")
        meta = ChapterResult(
            chapter_id=cid, status="done", chars=len(markdown), model="m", input_sha256="old"
        )
        (parts / f"ch_{cid:02d}.meta.json").write_text(meta.model_dump_json(), encoding="utf-8")
    (parts / "run.json").write_text(
        json.dumps({"models": {"writer": MODEL}, "language": "English"}), encoding="utf-8"
    )
    (folder / "note.md").write_text("# Previous note\n\nold content", encoding="utf-8")
    return folder


@pytest.fixture
def outage_api(authenticated_client_with_user, monkeypatch):
    client, username = authenticated_client_with_user
    folder = Path(get_user_app_dir(username, "tasks")) / "test-task"
    shutil.rmtree(folder, ignore_errors=True)
    _make_note_folder(folder)

    def resolve(user: str, task_folder: str) -> str:
        if user == username and task_folder == "test-task":
            return str(folder)
        raise HTTPException(status_code=404, detail="Task folder not found")

    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", resolve)

    def build_env(clerk_user_id, provider, model=None, *, task_id=None):
        return {
            "GATEWAY_API_KEY": clerk_user_id or "hosted-test-key",
            "GATEWAY_BASE_URL": "http://127.0.0.1:43123/v1",
        }

    def agent_env(run):
        return build_env(
            run.options.clerk_user_id,
            run.options.endpoint,
            run.options.model,
            task_id=run.options.task_id,
        )

    with patch.object(recipe_runner.RecipeRun, "agent_env", agent_env):
        yield client, username, folder
    shutil.rmtree(folder, ignore_errors=True)


@contextmanager
def _agent(agent: StreamingFakeAgent):
    with patch.object(recipe_runner, "run_agent_stream", agent.stream):
        yield agent


def _chapter_agent(intro: str = "new intro", graphs: str = "new graphs") -> StreamingFakeAgent:
    return StreamingFakeAgent(
        {
            "Intro": [f"## Intro\n\n{intro}"],
            "Graphs": [f"## Graphs\n\n{graphs}"],
        }
    )


def _head_text(folder: Path, kind: str, key: str) -> str:
    found = read_text_artifact(str(folder), kind, key)
    assert found is not None, f"missing head {kind}/{key}"
    return found[1]


def _outage_on_save(database_outage: _DatabaseOutage, *, stop_after: float | None = None):
    real_save = streaming_mod.note_store.save_note
    started = threading.Event()
    timer: list[threading.Timer] = []
    lock = threading.Lock()

    def save(*args, **kwargs):
        with lock:
            if not started.is_set():
                started.set()
                database_outage.start()
                if stop_after is not None:
                    timer_thread = threading.Timer(stop_after, database_outage.stop)
                    timer_thread.daemon = True
                    timer_thread.start()
                    timer.append(timer_thread)
        return real_save(*args, **kwargs)

    def cancel() -> None:
        for timer_thread in timer:
            timer_thread.cancel()

    return save, cancel


def test_outage_shorter_than_save_patience_completes_in_the_same_request(
    outage_api, created, database_outage, monkeypatch
):
    client, _username, folder = outage_api
    monkeypatch.setattr(streaming_mod, "_SAVE_PATIENCE_SECONDS", 3.0)
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
    agent = _chapter_agent()
    save, cancel = _outage_on_save(database_outage, stop_after=0.15)
    try:
        with _agent(agent), patch.object(
            streaming_mod.note_store, "save_note", side_effect=save
        ):
            response = _post(client, plan)
    finally:
        cancel()
    created.append(response.headers["X-Task-Id"])

    assert response.status_code == 200
    assert _events(response)[-1]["type"] == "done"
    assert ": ping\n\n" in response.text
    assert database_outage.blocked_queries > 0
    assert task_manager.get_task(response.headers["X-Task-Id"]).status == TaskStatus.COMPLETED
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in content and "new graphs" in content
    assert "new intro" in (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8")
    assert "new graphs" in (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8")


def test_outage_longer_than_save_patience_keeps_draft_and_retry_reuses_chapters(
    outage_api, created, database_outage, monkeypatch
):
    client, _username, folder = outage_api
    ensure_task_artifacts(str(folder))
    monkeypatch.setattr(streaming_mod, "_SAVE_PATIENCE_SECONDS", 0.15)
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
    first_agent = _chapter_agent()
    save, _cancel = _outage_on_save(database_outage)
    with _agent(first_agent), patch.object(
        streaming_mod.note_store, "save_note", side_effect=save
    ):
        response = _post(client, plan)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    events = _events(response)
    assert events[-1]["type"] == "error"
    assert events[-1]["message"] == streaming_mod._STEPWISE_DATABASE_OUTAGE_MESSAGE
    assert len(first_agent.calls) == 2
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
    assert (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"
    assert (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8") == "## Graphs\n\nold graphs"
    assert "new intro" in (folder / ".regenerate" / "ch_01.md").read_text(encoding="utf-8")

    database_outage.stop()
    assert _wait_for(
        lambda: task_manager.get_task(task_id).status == TaskStatus.FAILED
        and _head_text(folder, "note.chapter", "ch_01") == "## Intro\n\nold intro"
        and _head_text(folder, "note.chapter", "ch_02") == "## Graphs\n\nold graphs"
    )
    assert _head_text(folder, "note.chapter", "ch_01") == "## Intro\n\nold intro"
    assert _head_text(folder, "note.chapter", "ch_02") == "## Graphs\n\nold graphs"
    assert task_manager.get_task(task_id).error_message == streaming_mod._STEPWISE_DATABASE_OUTAGE_MESSAGE

    retry_agent = _chapter_agent("unused intro", "unused graphs")
    with _agent(retry_agent):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])
    assert retry.status_code == 200
    assert _events(retry)[-1]["type"] == "done"
    assert retry_agent.calls == []
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in content and "new graphs" in content


def test_outage_right_after_save_still_returns_done_and_completes_after_recovery(
    outage_api, created, database_outage
):
    client, _username, folder = outage_api
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
    agent = _chapter_agent()
    real_update = task_manager.update_task_status
    triggered = threading.Event()

    def update(task_id, status, *args, **kwargs):
        if status == TaskStatus.COMPLETED and not triggered.is_set():
            triggered.set()
            database_outage.start()
        return real_update(task_id, status, *args, **kwargs)

    with _agent(agent), patch.object(task_manager, "update_task_status", side_effect=update):
        response = _post(client, plan)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    assert triggered.is_set()
    assert _events(response)[-1]["type"] == "done"
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in content and "new graphs" in content

    database_outage.stop()
    assert _wait_for(lambda: task_manager.get_task(task_id).status == TaskStatus.COMPLETED)


def test_initial_chaptered_generation_failure_during_outage_marks_failed_after_recovery(
    outage_api, created, database_outage
):
    _client, username, folder = outage_api
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="initial",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(task.id)
    task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=5)
    stream = streaming_mod.generate_chaptered_note_stream_sse(
        base_version=0,
        task_folder=str(folder),
        model=MODEL,
        language="English",
        provider="",
        task_id=task.id,
        username=username,
        clerk_user_id=None,
    )
    database_outage.start()
    with patch.object(
        streaming_mod, "_chaptered_pipeline_items", side_effect=RuntimeError("provider failed")
    ):
        chunks = list(stream)
    database_outage.stop()

    events = [json.loads(chunk[6:]) for chunk in chunks if chunk.startswith("data: ")]
    assert events[0]["type"] == "start"
    assert events[-1]["type"] == "error"
    assert _wait_for(lambda: task_manager.get_task(task.id).status == TaskStatus.FAILED)


@contextmanager
def _lock_exit_outage(
    database_outage: _DatabaseOutage,
    lock_name: str,
    *,
    stop_after: float | None = None,
):
    real_lock = note_store.named_lock
    real_save = note_store.save_note
    fired = False
    save_started = False
    depth = 0
    timers: list[threading.Timer] = []
    guard = threading.Lock()

    def tracked_save(*args, **kwargs):
        nonlocal save_started
        save_started = True
        return real_save(*args, **kwargs)

    class _Lock:
        def __init__(self, name: str, timeout: int | None = None):
            self._name = name
            self._timeout = timeout
            self._ctx = None

        def __enter__(self):
            nonlocal depth
            self._ctx = real_lock(self._name, timeout=self._timeout)
            self._ctx.__enter__()
            if self._name == lock_name:
                with guard:
                    depth += 1
            return self

        def __exit__(self, exc_type, exc, tb):
            assert self._ctx is not None
            result = self._ctx.__exit__(exc_type, exc, tb)
            nonlocal fired, depth
            fire = False
            if self._name == lock_name:
                with guard:
                    depth -= 1
                    if depth == 0 and save_started and exc_type is None and not fired:
                        fired = True
                        fire = True
            if fire:
                database_outage.start()
                if stop_after is not None:
                    timer = threading.Timer(stop_after, database_outage.stop)
                    timer.daemon = True
                    timer.start()
                    timers.append(timer)
                raise OperationalError(
                    "COMMIT", {}, Exception("server closed the connection unexpectedly")
                )
            return result

    def lock_factory(name: str, timeout: int | None = None):
        return _Lock(name, timeout)

    try:
        with patch.object(note_store, "save_note", side_effect=tracked_save):
            yield lock_factory
    finally:
        for timer in timers:
            timer.cancel()


def _note_final_history(folder: Path):
    return get_artifact_store().history(
        workspace_for_task_folder(str(folder)), "note.final", "note"
    )


def _seed_note_artifacts(folder: Path, version: int = 4) -> None:
    ensure_task_artifacts(str(folder))
    (folder / ".note_version").write_text(str(version), encoding="utf-8")


def _stream_events(chunks: list[str]) -> list[dict]:
    return [json.loads(chunk[6:]) for chunk in chunks if chunk.startswith("data: ")]


def _start_processing_task(username: str, created: list[str]) -> str:
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="regenerate",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(task.id)
    task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=1)
    return task.id


def _stepwise_stream(username: str, folder: Path, task_id: str):
    ctx = load_regeneration_context(str(folder), f"clerk_{username}", username)
    plan = RegeneratePlan.model_validate_json(
        _plan(ctx.catalog.model_dump(), {"chapter:1", "chapter:2"})
    )
    return streaming_mod.generate_stepwise_note_stream_sse(
        base_version=note_helpers._get_note_version(username, "test-task"),
        task_folder=str(folder),
        context=ctx,
        plan=plan,
        model=MODEL,
        language="English",
        provider="",
        task_id=task_id,
        username=username,
        clerk_user_id=f"clerk_{username}",
    )


def _read_until_ping(stream) -> list[str]:
    chunks: list[str] = []
    chunk = next(stream)
    chunks.append(chunk)
    for _ in range(1000):
        if chunk == ": ping\n\n":
            return chunks
        chunk = next(stream)
        chunks.append(chunk)
    raise AssertionError("stream did not yield a heartbeat")


@contextmanager
def _lock_enter_outage_once(database_outage: _DatabaseOutage, lock_name: str):
    real_lock = note_store.named_lock
    fired = False
    guard = threading.Lock()

    def lock_factory(name: str, timeout: int | None = None):
        nonlocal fired
        if name == lock_name:
            with guard:
                first = not fired
                fired = True
            if first:
                database_outage.start()
                raise OperationalError(
                    "SELECT", {}, Exception("server closed the connection unexpectedly")
                )
        return real_lock(name, timeout=timeout)

    yield lock_factory


def test_save_retry_keeps_a_user_edit_made_before_the_note_is_replaced(
    outage_api, created, database_outage, monkeypatch
):
    _client, username, folder = outage_api
    _seed_note_artifacts(folder)
    monkeypatch.setattr(streaming_mod, "_SAVE_PATIENCE_SECONDS", 5.0)
    task_id = _start_processing_task(username, created)
    agent = _chapter_agent()
    lock_name = f"note:{username}:test-task"
    chunks: list[str] = []

    with (
        _lock_enter_outage_once(database_outage, lock_name) as lock_factory,
        patch.object(note_store, "named_lock", lock_factory),
        _agent(agent),
    ):
        stream = _stepwise_stream(username, folder, task_id)
        chunks.extend(_read_until_ping(stream))
        database_outage.stop()
        note_store.save_note(
            username,
            "test-task",
            "# User edit\n\nsaved while generation waited",
            source="edit",
            expected_version=4,
            file_name="note.md",
        )
        chunks.extend(stream)

    events = _stream_events(chunks)
    assert events[-1]["type"] == "done"
    assert events[-1]["kept_current"] is True
    assert events[-1]["final_content"] == "# User edit\n\nsaved while generation waited"
    saved = task_manager.get_task(task_id)
    assert saved.status == TaskStatus.COMPLETED
    assert saved.result["kept_current"] is True
    assert saved.result["message"] == (
        "You edited this note while it was being generated, so your text stays. "
        "The generated version is in version history."
    )
    assert (folder / "note.md").read_text(encoding="utf-8") == (
        "# User edit\n\nsaved while generation waited"
    )
    assert _head_text(folder, "note.final", "note") == (
        "# User edit\n\nsaved while generation waited"
    )
    assert note_helpers._get_note_version(username, "test-task") == 5
    snapshots = note_store.list_snapshots(username, "test-task")
    assert snapshots[0].source == "generate"
    draft = note_store.read_snapshot(username, "test-task", snapshots[0].id).content
    assert "new intro" in draft and "new graphs" in draft
    assert "new intro" in (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8")
    assert "new graphs" in (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8")
    assert not (folder / ".regenerate").exists()


def test_lock_transaction_exit_outage_resumes_without_duplicate_version(
    outage_api, created, database_outage, monkeypatch
):
    client, username, folder = outage_api
    _seed_note_artifacts(folder)
    history_before = len(_note_final_history(folder))
    monkeypatch.setattr(streaming_mod, "_SAVE_PATIENCE_SECONDS", 3.0)
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
    agent = _chapter_agent()
    lock_name = f"note:{username}:test-task"

    with (
        _lock_exit_outage(database_outage, lock_name, stop_after=0.5) as lock_factory,
        patch.object(note_store, "named_lock", lock_factory),
        _agent(agent),
    ):
        response = _post(client, plan)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    assert database_outage.blocked_queries > 0
    assert response.status_code == 200
    assert _events(response)[-1]["type"] == "done"
    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert note_helpers._get_note_version(username, "test-task") == 5
    assert len(_note_final_history(folder)) == history_before + 1
    body = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in body and "new graphs" in body
    assert _head_text(folder, "note.final", "note") == body
    assert "new intro" in (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8")
    assert "new graphs" in (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8")


def test_lock_transaction_exit_outage_past_patience_finishes_after_recovery(
    outage_api, created, database_outage, monkeypatch
):
    client, username, folder = outage_api
    _seed_note_artifacts(folder)
    history_before = len(_note_final_history(folder))
    monkeypatch.setattr(streaming_mod, "_SAVE_PATIENCE_SECONDS", 0.2)
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
    agent = _chapter_agent()
    lock_name = f"note:{username}:test-task"

    with (
        _lock_exit_outage(database_outage, lock_name) as lock_factory,
        patch.object(note_store, "named_lock", lock_factory),
        _agent(agent),
    ):
        response = _post(client, plan)
        task_id = response.headers["X-Task-Id"]
        created.append(task_id)
        assert _events(response)[-1]["type"] == "done"
        body = (folder / "note.md").read_text(encoding="utf-8")
        assert "new intro" in body and "new graphs" in body
        assert "new intro" in (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8")
        assert "new graphs" in (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8")

        database_outage.stop()
        assert _wait_for(_drained, timeout=5.0)

    assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
    assert note_helpers._get_note_version(username, "test-task") == 5
    assert len(_note_final_history(folder)) == history_before + 1
    assert _head_text(folder, "note.final", "note") == body
    assert "new intro" in (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8")


def test_finishing_a_save_keeps_a_later_user_edit(outage_api):
    _client, username, folder = outage_api
    version = note_helpers._get_note_version(username, "test-task")
    finish = {"source": "generate", "file_name": "note.md", "resume_from_version": version}
    note_store.save_note(username, "test-task", "# Generated", source="generate", file_name="note.md")
    note_store.save_note(username, "test-task", "# User edit", source="edit", file_name="note.md")

    note_store.finish_note_save(username, "test-task", "# Generated", **finish)

    assert (folder / "note.md").read_text(encoding="utf-8") == "# User edit"
    assert _head_text(folder, "note.final", "note") == "# User edit"
    assert note_helpers._get_note_version(username, "test-task") == version + 2


def test_stale_regenerate_task_is_expired_for_a_new_submission(outage_api, created):
    client, username, _folder = outage_api
    clerk_user_id = f"clerk_{username}"
    stale_pending = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="stale pending",
        clerk_user_id=clerk_user_id,
        short_id="test-task",
    )
    stale_processing = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="stale processing",
        clerk_user_id=clerk_user_id,
        short_id="test-task",
    )
    for stale, status in (
        (stale_pending, TaskStatus.PENDING),
        (stale_processing, TaskStatus.PROCESSING),
    ):
        created.append(stale.id)
        task_manager.update_task_status(
            stale.id, status, result={"regenerate": {"model": MODEL, "plan": {"steps": []}}}
        )
    with Session(engine) as session:
        stale_time = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=30)
        for stale in (stale_pending, stale_processing):
            job = session.get(TaskJob, stale.id)
            job.updated_at = stale_time
            session.add(job)
        session.commit()

    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1"})
    with _agent(_chapter_agent()):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])
    assert response.status_code == 200
    assert _events(response)[-1]["type"] == "done"
    for stale in (stale_pending, stale_processing):
        saved = task_manager.get_task(stale.id)
        assert saved.status == TaskStatus.TIMED_OUT
        assert "timed out" in (saved.error_message or "").lower()

    recent = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="recent",
        clerk_user_id=clerk_user_id,
        short_id="test-task",
    )
    created.append(recent.id)
    task_manager.update_task_status(
        recent.id,
        TaskStatus.PROCESSING,
        result={"regenerate": {"model": MODEL, "plan": {"steps": []}}},
    )
    with _agent(_chapter_agent()):
        blocked = _post(client, plan)
    assert blocked.status_code == 409
    assert task_manager.get_task(recent.id).status == TaskStatus.PROCESSING
