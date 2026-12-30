"""Stepwise regeneration keeps paid outline, chapter and repair results in `.regenerate/`."""

import json
import os
import threading
import time
from contextlib import contextmanager
from unittest.mock import patch

import pytest
from sqlalchemy import event
from sqlalchemy.exc import OperationalError

from app.core.config import settings
from app.core.db import engine
from app.document_parsing import note_routes
from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.chaptered import pipeline as chaptered_pipeline
from app.note_generation.chaptered import render_check
from app.note_generation.chaptered.models import Chapter, Usage
from app.note_generation.chaptered.recipe import RepairCheckpoint
from app.note_generation.stepwise import draft
from app.note_generation.stepwise import pipeline as stepwise_mod
from app.note_generation.stepwise.plan import (
    RegeneratePlan,
    load_regeneration_context,
)
from app.notes import source_materials
from app.persistence import outage
from app.persistence import task_jobs as data_api_tasks
from app.shared import path_helper
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import StorageReadError
from tests.note_generation.test_chaptered_writer import StreamingFakeAgent, _outline, _outline_reply
from tests.notes import test_stepwise_regenerate_api as regenerate_api
from tests.notes.test_stepwise_regenerate_api import (
    CATALOG_URL,
    MODEL,
    _events,
    _plan,
    _post,
    _save_note_to,
    _slides_dispatch,
)

api = regenerate_api.api
created = regenerate_api.created
folder = regenerate_api.folder

pytestmark = pytest.mark.usefixtures("configured_platform_provider")


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)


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


def _save_plan(client) -> str:
    return _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})


def _wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


def _drained() -> bool:
    with outage._lock:
        return not outage._queue and (outage._worker is None or not outage._worker.is_alive())


@pytest.fixture(autouse=True)
def _fast_outage(monkeypatch):
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.01)
    assert _wait_for(_drained)
    yield
    assert _wait_for(_drained)


@pytest.fixture
def database_outage():
    active = threading.Event()

    def cut(conn, cursor, statement, parameters, context, executemany):
        if active.is_set():
            raise OperationalError(
                statement, parameters, Exception("server closed the connection unexpectedly")
            )

    event.listen(engine, "before_cursor_execute", cut)
    try:
        yield active
    finally:
        active.clear()
        event.remove(engine, "before_cursor_execute", cut)
        assert _wait_for(_drained, timeout=10.0)


def _data_api_row(**overrides) -> dict:
    row = {
        "id": "source-1",
        "clerk_user_id": "clerk_test",
        "type": "slides",
        "status": "processing",
        "folder_id": None,
        "note_sort_order": 0,
        "shared_source_task_id": None,
        "model": "gpt-4o-mini",
        "original_filename": "slides.pdf",
        "short_id": "test-task",
        "display_name": None,
        "progress": 10,
        "current_step": None,
        "error_message": None,
        "result": None,
        "created_at": "2026-12-25T00:00:00+00:00",
        "updated_at": "2026-12-25T00:00:00+00:00",
    }
    row.update(overrides)
    return row


def test_save_failure_keeps_chapters_in_the_draft_and_retry_reuses_them_then_clears(api, created):
    client, _username, folder = api
    parts = folder / "note_parts"
    old_note = (folder / "note.md").read_text(encoding="utf-8")
    old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
    old_ch2 = (parts / "ch_02.md").read_text(encoding="utf-8")
    plan = _save_plan(client)

    first_agent = _chapter_agent()
    with (
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    events = _events(response)
    assert events[-1]["type"] == "error"
    assert "Failed to save note file" in events[-1]["message"]
    assert len(first_agent.calls) == 2
    assert (folder / "note.md").read_text(encoding="utf-8") == old_note
    assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
    assert (parts / "ch_02.md").read_text(encoding="utf-8") == old_ch2
    assert task_manager.get_task(response.headers["X-Task-Id"]).status == TaskStatus.FAILED

    draft = folder / ".regenerate"
    assert "new intro" in (draft / "ch_01.md").read_text(encoding="utf-8")
    assert "new graphs" in (draft / "ch_02.md").read_text(encoding="utf-8")
    catalog = client.get(CATALOG_URL).json()
    unfinished = catalog["unfinished"]
    assert unfinished is not None
    assert unfinished["steps"] == json.loads(plan)["steps"]
    assert unfinished["model"] == MODEL
    assert unfinished["provider"] == ""
    assert unfinished["finished_chapters"] == [1, 2]

    retry_agent = _chapter_agent("unused intro", "unused graphs")
    retry_plan = json.dumps({"steps": unfinished["steps"]})
    with (
        _agent(retry_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(
            client,
            retry_plan,
            model=unfinished["model"],
            language=unfinished["language"] or "",
        )
    created.append(retry.headers["X-Task-Id"])

    retry_events = _events(retry)
    assert retry_events[-1]["type"] == "done"
    assert retry_agent.calls == []
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in content and "new graphs" in content
    chapter_done = [
        event
        for event in retry_events
        if event.get("type") == "step_done" and event.get("step_id", "").startswith("chapter:")
    ]
    assert len(chapter_done) == 2
    assert all(event["status"] == "done" and event["tokens"] == 0 for event in chapter_done)
    assert all(
        event["detail"] == "Reused the finished chapter from the previous run"
        for event in chapter_done
    )
    assert not (folder / ".regenerate").exists()
    assert client.get(CATALOG_URL).json()["unfinished"] is None


def test_retry_after_a_failed_chapter_only_calls_the_failed_chapter(api, created):
    client, _username, folder = api
    parts = folder / "note_parts"
    plan = _save_plan(client)
    first_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\nfirst intro"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    with (
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    events = _events(response)
    assert events[-1]["type"] == "error"
    assert events[-1]["step_id"] == "chapter:2"
    assert len(first_agent.calls) == 2
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
    assert (parts / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"
    assert (parts / "ch_02.md").read_text(encoding="utf-8") == "## Graphs\n\nold graphs"
    draft = folder / ".regenerate"
    assert (draft / "ch_01.meta.json").exists()
    assert not (draft / "ch_02.meta.json").exists()

    retry_agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nfixed graphs"]})
    with (
        _agent(retry_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])

    retry_events = _events(retry)
    assert retry_events[-1]["type"] == "done"
    assert len(retry_agent.calls) == 1
    assert "## Graphs" in retry_agent.calls[0]["messages"][0]["content"]
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "first intro" in content and "fixed graphs" in content
    reused = next(
        event
        for event in retry_events
        if event.get("type") == "step_done" and event.get("step_id") == "chapter:1"
    )
    assert reused["tokens"] == 0
    assert reused["detail"] == "Reused the finished chapter from the previous run"
    assert not (folder / ".regenerate").exists()


def test_outline_and_all_chapters_are_reused_after_a_save_failure(api, created):
    client, _username, folder = api
    plan = _plan(client.get(CATALOG_URL).json(), {"outline"})
    base = _outline()
    expanded = base.model_copy(
        update={
            "chapters": [
                *base.chapters,
                Chapter(
                    id=3,
                    title="Extra",
                    summary="s3",
                    slide_keys=["aaaa0000_005"],
                    max_chars=2000,
                ),
            ]
        }
    )
    first_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\nnew intro"],
            "Graphs": ["## Graphs\n\nnew graphs"],
            "Extra": ["## Extra\n\nnew extra"],
        }
    )
    with (
        patch.object(
            recipe_runner,
            "complete",
            return_value=(_outline_reply(expanded), Usage(input_tokens=10, output_tokens=5)),
        ) as generate,
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    assert _events(response)[-1]["type"] == "error"
    assert len(generate.call_args_list) == 1
    assert len(first_agent.calls) == 3
    assert (folder / "note_parts" / "outline.json").read_text(encoding="utf-8") == _outline().model_dump_json()
    draft = folder / ".regenerate"
    assert (draft / "outline.json").exists()
    assert (draft / "ch_03.meta.json").exists()
    unfinished = client.get(CATALOG_URL).json()["unfinished"]
    assert unfinished["finished_chapters"] == [1, 2, 3]

    retry_agent = _chapter_agent("unused intro", "unused graphs")
    retry_agent.script["Extra"] = ["## Extra\n\nunused extra"]
    with (
        patch.object(recipe_runner, "complete") as generate_retry,
        _agent(retry_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])

    retry_events = _events(retry)
    assert retry_events[-1]["type"] == "done"
    generate_retry.assert_not_called()
    assert retry_agent.calls == []
    outline_event = next(
        event
        for event in retry_events
        if event.get("type") == "step_done" and event.get("step_id") == "outline"
    )
    assert outline_event["tokens"] == 0
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert "new intro" in content and "new graphs" in content and "new extra" in content
    assert not (folder / ".regenerate").exists()


def test_a_failed_run_after_switching_models_lists_only_the_new_models_finished_chapters(api, created):
    client, _username, folder = api
    plan = _save_plan(client)
    first_agent = _chapter_agent()
    with (
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        first = _post(client, plan)
    created.append(first.headers["X-Task-Id"])
    assert _events(first)[-1]["type"] == "error"
    assert len(first_agent.calls) == 2
    draft_dir = folder / ".regenerate"
    assert json.loads((draft_dir / "ch_01.meta.json").read_text(encoding="utf-8"))["model"] == MODEL
    assert json.loads((draft_dir / "ch_02.meta.json").read_text(encoding="utf-8"))["model"] == MODEL

    retry_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\nother intro"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    with (
        _agent(retry_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan, model="claude-opus-5-5")
    created.append(retry.headers["X-Task-Id"])

    events = _events(retry)
    assert events[-1]["type"] == "error"
    assert events[-1]["step_id"] == "chapter:2"
    assert len(retry_agent.calls) == 2
    assert json.loads((draft_dir / "ch_01.meta.json").read_text(encoding="utf-8"))["model"] == "claude-opus-5-5"
    assert json.loads((draft_dir / "ch_02.meta.json").read_text(encoding="utf-8"))["model"] == MODEL
    assert draft.finished_chapters(str(folder), "claude-opus-5-5") == [1]
    assert draft.finished_chapters(str(folder), MODEL) == []
    unfinished = client.get(CATALOG_URL).json()["unfinished"]
    assert unfinished is not None
    assert unfinished["model"] == "claude-opus-5-5"
    assert unfinished["finished_chapters"] == [1]


def test_repair_result_is_reused_without_calling_repair_again(api, created):
    client, _username, folder = api
    plan = _plan(client.get(CATALOG_URL).json(), {"repair"})
    repaired_markdowns: list[str] = []
    repair_calls: list[dict] = []

    def check(payload, timeout_for=None, **kwargs):
        if "markdown" in payload:
            repaired_markdowns.append(payload["markdown"])
        return regenerate_api._repair_check(payload, timeout_for, **kwargs)

    with (
        patch.object(render_check, "_run_check", side_effect=check),
        patch.object(
            recipe_runner,
            "run_agent_stream",
            side_effect=regenerate_api._repair_stream(calls=repair_calls),
        ),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    assert _events(response)[-1]["type"] == "error"
    assert len(repaired_markdowns) == 2
    assert len(repair_calls) == 1
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
    draft = folder / ".regenerate"
    assert (draft / "repair.md").exists()
    assert (draft / "repair.meta.json").exists()
    unfinished = client.get(CATALOG_URL).json()["unfinished"]
    assert unfinished["finished_chapters"] == []

    with (
        patch.object(render_check, "_run_check", side_effect=check),
        patch.object(
            recipe_runner,
            "run_agent_stream",
            side_effect=regenerate_api._repair_stream(calls=repair_calls),
        ),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])

    retry_events = _events(retry)
    assert retry_events[-1]["type"] == "done" and retry_events[-1]["updated"] is True
    assert len(repaired_markdowns) == 2
    assert len(repair_calls) == 1
    repair_done = next(
        event
        for event in retry_events
        if event.get("type") == "step_done" and event.get("step_id") == "repair"
    )
    assert repair_done["tokens"] == 0
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert content.endswith("<!-- repaired -->")
    repair_final = (folder / "note_parts" / "repair" / "final.md").read_text(encoding="utf-8")
    assert repair_final == content
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(folder))
    head = store.head(workspace, "note.repair", "final")
    assert head is not None
    assert store.read_text(head) == content
    assert head.validation_report == {
        "issues_before": 1,
        "issues_after": 0,
        "repaired_blocks": 1,
        "repair_rounds": 1,
        "fallback_blocks": 0,
    }
    assert not (folder / ".regenerate").exists()


def test_a_storage_read_fault_reading_the_repair_draft_stops_the_repair_call(api, created):
    client, _username, folder = api
    plan = _plan(client.get(CATALOG_URL).json(), {"repair"})
    repair_calls: list[str] = []

    def check(payload, timeout_for=None, **kwargs):
        if "markdown" in payload:
            repair_calls.append(payload["markdown"])
        return regenerate_api._repair_check(payload, timeout_for, **kwargs)

    with (
        patch.object(render_check, "_run_check", side_effect=check),
        patch.object(
            recipe_runner,
            "run_agent_stream",
            side_effect=regenerate_api._repair_stream(),
        ),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        first = _post(client, plan)
    created.append(first.headers["X-Task-Id"])
    assert _events(first)[-1]["type"] == "error"
    assert len(repair_calls) == 2

    real_load = path_helper.UniversalFileHandler.load_checkpoint_pair

    def fail_repair_draft(body_path, meta_path, accept):
        if meta_path.endswith(".regenerate/repair.meta.json"):
            raise StorageReadError("store down")
        return real_load(body_path, meta_path, accept)

    with (
        patch.object(
            path_helper.UniversalFileHandler, "load_checkpoint_pair", side_effect=fail_repair_draft
        ),
        patch.object(render_check, "_run_check", side_effect=check),
        patch.object(recipe_runner, "run_agent_stream") as stream,
        patch.object(streaming_mod.note_store, "save_note") as save,
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])
    assert _events(retry)[-1]["type"] == "error"
    assert len(repair_calls) == 2
    stream.assert_not_called()
    save.assert_not_called()


def test_a_finished_source_step_is_marked_keep_in_an_unfinished_catalog(api, created):
    client, username, folder = api
    source_task = regenerate_api._seed_slides_source_task(client, username, folder)
    created.append(source_task.id)
    plan = _plan(client.get(CATALOG_URL).json(), {"slides", "chapter:1"})
    agent = StreamingFakeAgent({"Intro": [AgentBridgeError("401 Unauthorized")]})
    with (
        patch.object(
            stepwise_mod,
            "dispatch_slides_task",
            side_effect=_slides_dispatch(folder, created),
        ),
        _agent(agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    events = _events(response)
    assert events[-1]["type"] == "error"
    assert events[-1]["step_id"] == "chapter:1"
    assert (folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8").startswith("{")
    steps = {step["id"]: step["action"] for step in client.get(CATALOG_URL).json()["unfinished"]["steps"]}
    assert steps["slides"] == "keep"
    assert steps["chapter:1"] == "regenerate"
    assert steps["outline"] == "keep"
    assert steps["chapter:2"] == "keep"
    assert steps["repair"] == "keep"


def test_a_new_source_change_hides_the_unfinished_draft(api, created):
    client, _username, folder = api
    plan = _save_plan(client)
    with (
        _agent(_chapter_agent()),
        patch.object(streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])
    assert _events(response)[-1]["type"] == "error"
    assert client.get(CATALOG_URL).json()["unfinished"] is not None

    (folder / source_materials.SOURCE_CHANGE_FILE).write_text(
        json.dumps(
            {
                "changed": True,
                "kinds": ["slides"],
                "changed_at": "2026-12-25T00:00:00+00:00",
            }
        ),
        encoding="utf-8",
    )

    assert client.get(CATALOG_URL).json()["unfinished"] is None


def test_a_client_disconnect_keeps_finished_chapters_in_the_draft_and_restores_note_parts(api, created):
    _client, username, folder = api
    parts = folder / "note_parts"
    old_outline = (parts / "outline.json").read_text(encoding="utf-8")
    old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
    old_ch2 = (parts / "ch_02.md").read_text(encoding="utf-8")
    ctx = load_regeneration_context(str(folder), f"clerk_{username}", username)
    plan = RegeneratePlan.model_validate_json(
        _plan(ctx.catalog.model_dump(), {"chapter:1", "chapter:2"})
    )
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="regenerate",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(task.id)
    task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=1)

    base_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\ndisconnect intro"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    blocked = threading.Event()
    release = threading.Event()

    def blocked_stream(payload, on_event, *, timeout, env=None, cancel_event=None):
        if "## Graphs" in payload["messages"][0]["content"]:
            blocked.set()
            assert release.wait(5)
        return base_agent.stream(payload, on_event, timeout=timeout, env=env, cancel_event=cancel_event)

    stream = streaming_mod.generate_stepwise_note_stream_sse(
        task_folder=str(folder),
        context=ctx,
        plan=plan,
        model=MODEL,
        language="English",
        provider="",
        task_id=task.id,
        username=username,
        clerk_user_id=f"clerk_{username}",
        base_version=0,
    )
    with (
        patch.object(streaming_mod, "_STEPWISE_CANCEL_WAIT_SECONDS", 5.0),
        patch.object(recipe_runner, "run_agent_stream", blocked_stream),
        patch.object(streaming_mod.note_store, "save_note") as save,
    ):
        assert next(stream).startswith("data: ")
        saw_first_chapter = False
        for _ in range(100):
            line = next(stream)
            if not line.startswith("data: "):
                continue
            event = json.loads(line[6:])
            if event.get("type") == "chapter_done" and event.get("chapter_id") == 1:
                saw_first_chapter = True
                break
        assert saw_first_chapter
        assert blocked.wait(5)
        close_thread = threading.Thread(target=stream.close)
        close_thread.start()
        threading.Event().wait(0.2)
        release.set()
        close_thread.join(10)
        assert not close_thread.is_alive()

    save.assert_not_called()
    saved = task_manager.get_task(task.id)
    assert saved.status == TaskStatus.FAILED
    assert "Connection lost" in (saved.error_message or "")
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
    assert (parts / "outline.json").read_text(encoding="utf-8") == old_outline
    assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
    assert (parts / "ch_02.md").read_text(encoding="utf-8") == old_ch2
    draft = folder / ".regenerate"
    assert "disconnect intro" in (draft / "ch_01.md").read_text(encoding="utf-8")
    assert (draft / "ch_01.meta.json").exists()
    assert not (draft / "ch_02.meta.json").exists()


def test_a_source_wait_survives_one_database_outage_while_polling(api, created):
    client, username, folder = api
    seeded = regenerate_api._seed_slides_source_task(client, username, folder)
    created.append(seeded.id)
    plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
    source_ids: list[str] = []
    base_dispatch = _slides_dispatch(folder, created, total_tokens=7)

    def dispatch(**kwargs):
        source_ids.append(kwargs["task_id"])
        base_dispatch(**kwargs)

    real_get = task_manager.get_task
    outages: list[str] = []

    def flaky_get(task_id, **kwargs):
        task = real_get(task_id, **kwargs)
        if (
            not outages
            and source_ids
            and task_id == source_ids[0]
            and task is not None
            and task.status == TaskStatus.COMPLETED
        ):
            outages.append(task_id)
            raise OperationalError("SELECT task_jobs", {}, Exception("connection lost"))
        return task

    with (
        patch.object(stepwise_mod, "_SOURCE_POLL_SECONDS", 0.01),
        patch.object(stepwise_mod, "dispatch_slides_task", side_effect=dispatch),
        patch.object(task_manager, "get_task", side_effect=flaky_get),
        patch.object(streaming_mod.note_store, "save_note") as save,
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    assert response.status_code == 200, response.text
    events = _events(response)
    assert events[-1]["type"] == "done"
    assert outages == source_ids
    assert task_manager.get_task(source_ids[0]).status == TaskStatus.COMPLETED
    assert task_manager.get_task(response.headers["X-Task-Id"]).status == TaskStatus.COMPLETED
    save.assert_not_called()
    committed = json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
    assert committed == {"page_001": {"detailed_markdown": "new slide"}}


def test_a_source_cancellation_during_a_database_outage_lands_after_recovery(
    api, created, monkeypatch
):
    _client, username, _folder = api
    source = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model="gpt-4o-mini",
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(source.id)
    task_manager.update_task_status(source.id, TaskStatus.PROCESSING, progress=10)
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.01)
    real_get = task_manager.get_task
    failures: list[str] = []

    def flaky_get(task_id, **kwargs):
        if task_id == source.id and not failures:
            failures.append(task_id)
            raise OperationalError("SELECT task_jobs", {}, Exception("connection lost"))
        return real_get(task_id, **kwargs)

    monkeypatch.setattr(task_manager, "get_task", flaky_get)

    def drained() -> bool:
        with outage._lock:
            return not outage._queue and (outage._worker is None or not outage._worker.is_alive())

    with patch.object(stepwise_mod, "stop_dispatched_task") as stop:
        stepwise_mod._cancel_source_task(source.id)
        assert failures == [source.id]
        assert _wait_for(lambda: task_manager.get_task(source.id).status == TaskStatus.CANCELLED)
    assert _wait_for(drained)
    stop.assert_called_once()
    assert task_manager.get_task(source.id).status == TaskStatus.CANCELLED


def test_retry_after_outage_on_first_status_write_starts_again(api, created, database_outage):
    client, username, folder = api
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1"})
    real_create = task_manager.create_task
    started_ids: list[str] = []

    def create_then_outage(*args, **kwargs):
        task = real_create(*args, **kwargs)
        started_ids.append(task.id)
        database_outage.set()
        return task

    with patch.object(task_manager, "create_task", side_effect=create_then_outage):
        with pytest.raises(OperationalError):
            _post(client, plan)
    created.extend(started_ids)
    assert len(started_ids) == 1
    failed_id = started_ids[0]

    database_outage.clear()
    assert _wait_for(lambda: task_manager.get_task(failed_id).status == TaskStatus.FAILED)
    assert _wait_for(_drained)
    failed = task_manager.get_task(failed_id)
    assert failed.result is not None
    assert failed.result["regenerate"]["language"] == "English"

    retry_agent = _chapter_agent()
    with (
        _agent(retry_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])
    assert retry.status_code == 200, retry.text
    assert _events(retry)[-1]["type"] == "done"
    assert "new intro" in (folder / "note.md").read_text(encoding="utf-8")

    active = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="running",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(active.id)
    task_manager.update_task_status(active.id, TaskStatus.PROCESSING, progress=10)
    blocked = _post(client, plan)
    assert blocked.status_code == 409
    assert "already running" in blocked.json()["detail"]


def test_outage_while_leaving_the_submission_lock_fails_the_task(api, created):
    client, _username, folder = api
    plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1"})
    real_lock = note_routes.named_lock

    @contextmanager
    def lost_commit(name, timeout=None):
        with real_lock(name, timeout=timeout):
            yield
        raise OperationalError("COMMIT", {}, Exception("connection lost"))

    with patch.object(note_routes, "named_lock", lost_commit), pytest.raises(OperationalError):
        _post(client, plan)

    with (
        _agent(_chapter_agent()),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        retry = _post(client, plan)
    created.append(retry.headers["X-Task-Id"])
    assert retry.status_code == 200, retry.text
    assert _events(retry)[-1]["type"] == "done"


def test_source_dispatch_outage_fails_the_child_and_the_plan_retries(api, created, database_outage):
    client, username, folder = api
    seeded = regenerate_api._seed_slides_source_task(client, username, folder)
    created.append(seeded.id)
    plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
    base_dispatch = _slides_dispatch(folder, created)
    source_ids: list[str] = []
    outage_started = {"done": False}

    def dispatch(**kwargs):
        source_ids.append(kwargs["task_id"])
        if not outage_started["done"]:
            outage_started["done"] = True
            database_outage.set()
        return base_dispatch(**kwargs)

    with (
        patch.object(stepwise_mod, "dispatch_slides_task", side_effect=dispatch),
        patch.object(stepwise_mod, "_SOURCE_TIMEOUT_SECONDS", 5.0),
        patch.object(stepwise_mod, "_SOURCE_POLL_SECONDS", 0.01),
    ):
        response = _post(client, plan)
        parent_id = response.headers["X-Task-Id"]
        created.append(parent_id)
        assert len(source_ids) == 1
        assert _events(response)[-1]["type"] == "error"

        database_outage.clear()
        assert _wait_for(lambda: task_manager.get_task(source_ids[0]).status == TaskStatus.FAILED)
        assert _wait_for(lambda: task_manager.get_task(parent_id).status == TaskStatus.FAILED)
        assert _wait_for(_drained)
        failed_source = task_manager.get_task(source_ids[0])
        assert failed_source.result["workflow"]["stepwise_source"] == "slides"

        retry = _post(client, plan)
        created.append(retry.headers["X-Task-Id"])
        assert retry.status_code == 200, retry.text
        events = _events(retry)
        assert events[-1]["type"] == "done"
        assert task_manager.get_task(retry.headers["X-Task-Id"]).status == TaskStatus.COMPLETED


def test_data_api_task_read_failure_keeps_polling_until_the_source_completes(monkeypatch):
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(stepwise_mod, "_SOURCE_POLL_SECONDS", 0.01)
    completed = _data_api_row(status="completed", progress=100, result={"total_tokens": 3})
    attempts = {"count": 0}

    def get_task(task_id):
        attempts["count"] += 1
        if attempts["count"] <= 2:
            raise data_api_tasks.TaskJobsError("Task metadata lookup failed")
        return completed

    monkeypatch.setattr(data_api_tasks, "get_task", get_task)
    progress: list[int] = []

    task = stepwise_mod._wait_source_task(
        "source-1",
        label="Slide parsing",
        progress=progress.append,
        should_stop=lambda: False,
    )

    assert task.status == TaskStatus.COMPLETED
    assert task.result == {"total_tokens": 3}
    assert attempts["count"] == 3
    assert progress and progress[-1] == 100


def test_data_api_task_read_failure_queues_cancellation_until_it_lands(monkeypatch):
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    row = _data_api_row(id="source-cancel")
    attempts = {"count": 0}

    def get_task(task_id):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise data_api_tasks.TaskJobsError("Task metadata lookup failed")
        return row

    updates: list[str] = []

    def update_task_status(task_id, status, **kwargs):
        updates.append(status)
        return {"id": task_id, "status": status}

    monkeypatch.setattr(data_api_tasks, "get_task", get_task)
    monkeypatch.setattr(data_api_tasks, "update_task_status", update_task_status)

    with patch.object(stepwise_mod, "stop_dispatched_task") as stop:
        stepwise_mod._cancel_source_task("source-cancel")
        assert _wait_for(lambda: updates == ["cancelled"] and _drained())

    assert attempts["count"] == 2
    stop.assert_called_once()
    assert updates == ["cancelled"]


OLD_DRAFT_BODIES = {
    1: "## Intro\n\nold draft intro",
    2: "## Graphs\n\nold draft graphs",
}
OLD_DRAFT_META = {
    1: {
        "chapter_id": 1,
        "status": "done",
        "chars": 25,
        "attempts": 1,
        "rewrite_rounds": 0,
        "model": MODEL,
        "degraded": False,
        "input_sha256": "cf0a9a4e73f102ba7cd0e067d05dfc265cb94cb4e4b71017a9a0f6fad09ba556",
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cache_read_tokens": 0,
            "cache_write_tokens": 1000,
            "cost_usd": 0.00016,
        },
        "latency_s": 0.023389577865600586,
        "error": None,
        "content_sha256": "dbc8b7fe96a8d060517d5fb7c57111997366a86deb1a9d692a456c7d36ba7a83",
    },
    2: {
        "chapter_id": 2,
        "status": "done",
        "chars": 27,
        "attempts": 1,
        "rewrite_rounds": 0,
        "model": MODEL,
        "degraded": False,
        "input_sha256": "4686f51b9a72d7a045a1154961c720d7407a7bf109b85239cf0e9ed8fd058e36",
        "usage": {
            "input_tokens": 100,
            "output_tokens": 50,
            "cache_read_tokens": 0,
            "cache_write_tokens": 1000,
            "cost_usd": 0.00016,
        },
        "latency_s": 0.03182625770568848,
        "error": None,
        "content_sha256": "a641bf1066ef7e7239de6c6747218e9e657a8f932f0ecaa1a333262cff11bca6",
    },
}


def test_an_old_format_draft_fixture_is_reused_directly(api, created):
    client, _username, folder = api
    draft = folder / ".regenerate"
    draft.mkdir()
    for chapter_id, body in OLD_DRAFT_BODIES.items():
        (draft / f"ch_{chapter_id:02d}.md").write_text(body, encoding="utf-8")
        (draft / f"ch_{chapter_id:02d}.meta.json").write_text(
            json.dumps(OLD_DRAFT_META[chapter_id], ensure_ascii=False, indent=2), encoding="utf-8"
        )
    plan = _save_plan(client)
    agent = _chapter_agent("unused intro", "unused graphs")
    with (
        _agent(agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        response = _post(client, plan)
    created.append(response.headers["X-Task-Id"])

    assert _events(response)[-1]["type"] == "done"
    assert agent.calls == []
    content = (folder / "note.md").read_text(encoding="utf-8")
    assert OLD_DRAFT_BODIES[1] in content and OLD_DRAFT_BODIES[2] in content
    assert not (folder / ".regenerate").exists()


def test_a_language_switch_does_not_report_chapters_from_the_previous_language(api, created):
    client, _username, folder = api
    plan = _save_plan(client)
    first_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\nenglish intro"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    with (
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        first = _post(client, plan, language="English")
    created.append(first.headers["X-Task-Id"])
    first_events = _events(first)
    assert first_events[-1]["type"] == "error"
    assert first_events[-1]["step_id"] == "chapter:2"
    unfinished = client.get(CATALOG_URL).json()["unfinished"]
    assert unfinished is not None
    assert unfinished["language"] == "English"
    assert unfinished["finished_chapters"] == [1]

    second_agent = StreamingFakeAgent(
        {
            "Intro": [AgentBridgeError("401 Unauthorized")],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    with (
        _agent(second_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        second = _post(client, plan, language="中文")
    created.append(second.headers["X-Task-Id"])
    second_events = _events(second)
    assert second_events[-1]["type"] == "error"
    assert second_events[-1]["step_id"] == "chapter:1"
    assert len(second_agent.calls) == 2
    unfinished = client.get(CATALOG_URL).json()["unfinished"]
    assert unfinished is not None
    assert unfinished["language"] == "中文"
    assert unfinished["finished_chapters"] == []


def test_a_repeated_failure_before_any_chapter_start_keeps_the_reported_finished_chapters(api, created):
    client, _username, folder = api
    plan = _save_plan(client)
    first_agent = StreamingFakeAgent(
        {
            "Intro": ["## Intro\n\nfirst intro"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    with (
        _agent(first_agent),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        first = _post(client, plan)
    created.append(first.headers["X-Task-Id"])
    assert _events(first)[-1]["step_id"] == "chapter:2"
    assert client.get(CATALOG_URL).json()["unfinished"]["finished_chapters"] == [1]

    with patch.object(recipe_runner.RecipeRun, "agent_env", side_effect=RuntimeError("model unavailable")):
        second = _post(client, plan)
    created.append(second.headers["X-Task-Id"])
    second_events = _events(second)
    assert second_events[-1]["type"] == "error"
    assert second_events[-1]["step_id"] == "chapter:1"
    catalog = client.get(CATALOG_URL).json()
    assert catalog["unfinished"]["model"] == MODEL
    assert catalog["unfinished"]["finished_chapters"] == [1]


def test_storage_read_faults_in_draft_reads_are_raised(api, created):
    client, _username, folder = api
    (folder / ".regenerate").mkdir()
    (folder / ".regenerate" / "run.json").write_bytes(b"\xff\xfe\x00")
    assert draft.load_run(str(folder)) is None
    with patch.object(
        path_helper.UniversalFileHandler,
        "read_current_file",
        side_effect=StorageReadError("store down"),
    ):
        with pytest.raises(StorageReadError):
            draft.load_run(str(folder))
    with patch.object(
        path_helper.UniversalFileHandler,
        "load_checkpoint_pair",
        side_effect=StorageReadError("store down"),
    ):
        with pytest.raises(StorageReadError):
            RepairCheckpoint(str(folder / ".regenerate" / "repair")).load("key")
    with patch.object(
        path_helper.UniversalFileHandler,
        "list_files",
        side_effect=StorageReadError("store down"),
    ):
        with pytest.raises(StorageReadError):
            draft.finished_chapters(str(folder), MODEL)

    real_read = path_helper.UniversalFileHandler.read_current_file

    def fail_run(path, *args, **kwargs):
        if path.endswith(".regenerate/run.json"):
            raise StorageReadError("store down")
        return real_read(path, *args, **kwargs)

    with patch.object(
        path_helper.UniversalFileHandler, "read_current_file", side_effect=fail_run
    ):
        assert client.get(CATALOG_URL).status_code == 503

    real_list = path_helper.UniversalFileHandler.list_files

    def fail_drafts(dir_path, pattern="*", *, strict=False):
        if os.path.normpath(dir_path).endswith(".regenerate"):
            raise StorageReadError("store down")
        return real_list(dir_path, pattern, strict=strict)

    with (
        patch.object(path_helper.UniversalFileHandler, "list_files", side_effect=fail_drafts),
        patch.object(recipe_runner, "complete") as generate,
    ):
        with pytest.raises(StorageReadError):
            chaptered_pipeline.plan_outline(
                str(folder),
                model=MODEL,
                language="English",
                lecture_name="L",
                draft_dir=str(folder / ".regenerate"),
            )
    generate.assert_not_called()
