"""Cancellation at the model boundary of chaptered SSE requests."""

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from functools import partial
from pathlib import Path
from unittest.mock import patch

import anyio
import httpx
import pytest

from app.auth.dependencies import CurrentUser
from app.document_parsing import note_routes, streaming
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.agent_server import release_agent
from app.gateway.errors import EndpointNotConfiguredError, GatewayNotFoundError
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm import endpoint_config_service as endpoints
from app.note_generation.chaptered import render_check
from app.note_generation.chaptered.pipeline import generate_chaptered_note
from app.note_generation.stepwise import pipeline as stepwise
from app.notes import note_helpers
from app.shared.agents_bridge import AgentBridgeError
from app.shared.user_paths import resolve_user_task_folder
from tests.note_generation.test_generation_recipe import Model, _outline_three, _slides_folder, patched_model
from tests.notes import test_stepwise_regenerate_api as regen

pytestmark = pytest.mark.usefixtures("configured_platform_provider")
api = regen.api
created = regen.created
folder = regen.folder
local_storage = regen.local_storage


def _start(user, *, mode="chaptered", review_outline=False):
    return note_routes.generate_note_stream(
        "test-task", regen.MODEL, language="English", provider="", mode=mode,
        review_outline=review_outline, current_user=user,
    )


async def _consume(response, disconnect=None):
    events = []

    async def receive():
        if disconnect is None:
            await anyio.sleep_forever()
        return await disconnect()

    async def send(message):
        body = message.get("body", b"")
        if body.startswith(b"data: "):
            events.append(json.loads(body[6:]))

    await response({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send)
    return events


@pytest.mark.parametrize("entry", ["generate", "stepwise"])
def test_stop_during_chapter(api, created, monkeypatch, entry):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    catalog = client.get(regen.CATALOG_URL).raise_for_status().json()
    model = Model(_outline_three())
    # A single writer puts the third chapter in the queue while the second one is blocked.
    monkeypatch.setattr(streaming, "generate_chaptered_note", partial(streaming.generate_chaptered_note, concurrency=1))
    monkeypatch.setattr(stepwise, "CONCURRENCY", 1)
    parts = folder / "note_parts"
    previous_note = (folder / "note.md").read_bytes()
    previous_parts = {p.relative_to(parts): p.read_bytes() for p in parts.rglob("*") if p.is_file()}
    if entry == "stepwise":
        response = note_routes.regenerate_note_stepwise(
            "test-task", regen._plan(catalog, {"chapter:1", "chapter:2"}),
            regen.MODEL, "English", "", user,
        )
    else:
        response = _start(user)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)
    started = threading.Event()
    stopped = threading.Event()
    times = {}

    def write(payload, on_event, *, cancel_event, **kwargs):
        result = model.stream(payload, on_event, **kwargs)
        if model.calls() == ["Intro", "Graphs"]:
            started.set()
            times["request"] = time.monotonic()
            client.post(f"/api/file_parser/task/{task_id}/cancel").raise_for_status()
            if cancel_event.wait(35):
                times["stop"] = time.monotonic()
                stopped.set()
                raise AgentBridgeError("Agent run was cancelled")
        return result

    with (
        patched_model(model),
        patch.object(recipe_runner, "run_agent_stream", write),
        patch.object(streaming, "capture_error") as capture,
        patch.object(streaming.note_store, "save_note") as save,
    ):
        events = anyio.run(_consume, response)
        assert started.is_set(), events
        assert stopped.wait(35), (model.calls(), events[-1])
        assert times["stop"] - times["request"] < 10
        assert model.calls() == ["Intro", "Graphs"]
        capture.assert_not_called()
        save.assert_not_called()
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.CANCELLED
        assert events[-1] == {"type": "error", "message": "Task was deleted or cancelled"}
        assert (folder / "note.md").read_bytes() == previous_note
        if entry == "stepwise":
            assert {p.relative_to(parts): p.read_bytes() for p in parts.rglob("*") if p.is_file()} == previous_parts
            assert "Intro body" in (folder / ".regenerate" / "ch_01.md").read_text()
        else:
            assert model.counts() == (1, 2, 0)
            retry = _start(user)
            created.append(retry.headers["X-Task-Id"])
            assert anyio.run(_consume, retry)[-1]["type"] == "done"
            assert model.counts() == (1, 4, 0)
            assert model.calls() == ["Intro", "Graphs", "Graphs", "Extra"]


def test_disconnect_finishes_remaining_chapters(api, created, monkeypatch):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda _user, _task: str(folder))
    model = Model(_outline_three())
    monkeypatch.setattr(streaming, "generate_chaptered_note", partial(streaming.generate_chaptered_note, concurrency=1))
    response = _start(user)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)
    second_started = threading.Event()
    release = threading.Event()

    async def disconnect():
        assert await anyio.to_thread.run_sync(second_started.wait, 35)
        threading.Timer(0.2, release.set).start()
        return {"type": "http.disconnect"}

    def write(payload, on_event, *, cancel_event=None, **kwargs):
        result = model.stream(payload, on_event, **kwargs)
        if model.calls() == ["Intro", "Graphs"]:
            second_started.set()
            assert release.wait(35)
        return result

    with (
        patched_model(model),
        patch.object(recipe_runner, "run_agent_stream", write),
        patch.object(streaming, "capture_error") as capture,
    ):
        events = anyio.run(_consume, response, disconnect)
    capture.assert_not_called()
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED, events
    assert model.counts() == (1, 3, 0)
    assert model.calls() == ["Intro", "Graphs", "Extra"]
    body = (folder / "note.md").read_text(encoding="utf-8")
    assert "Intro body" in body and "Graphs body" in body and "Extra body" in body
    assert "old content" not in body


def test_cancel_after_disconnect_stops_the_run(api, created, monkeypatch):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    model = Model(_outline_three())
    monkeypatch.setattr(streaming, "generate_chaptered_note", partial(streaming.generate_chaptered_note, concurrency=1))
    previous_note = (folder / "note.md").read_bytes()
    response = _start(user)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)
    started = threading.Event()
    stopped = threading.Event()
    times = {}

    def request_cancel():
        times["request"] = time.monotonic()
        client.post(f"/api/file_parser/task/{task_id}/cancel").raise_for_status()

    async def disconnect():
        assert await anyio.to_thread.run_sync(started.wait, 35)
        threading.Timer(0.2, request_cancel).start()
        return {"type": "http.disconnect"}

    def write(payload, on_event, *, cancel_event=None, **kwargs):
        result = model.stream(payload, on_event, **kwargs)
        if model.calls() == ["Intro", "Graphs"]:
            started.set()
            if cancel_event.wait(35):
                times["stop"] = time.monotonic()
                stopped.set()
                raise AgentBridgeError("Agent run was cancelled")
        return result

    with (
        patched_model(model),
        patch.object(recipe_runner, "run_agent_stream", write),
        patch.object(streaming, "capture_error") as capture,
        patch.object(streaming.note_store, "save_note") as save,
    ):
        anyio.run(_consume, response, disconnect)
        assert started.is_set()
        assert stopped.wait(35), (model.calls(), task_manager.get_task(task_id).status)
    assert 0 <= times["stop"] - times["request"] < 10
    assert model.calls() == ["Intro", "Graphs"]
    capture.assert_not_called()
    save.assert_not_called()
    assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED
    assert (folder / "note.md").read_bytes() == previous_note


def test_disconnect_during_outline_planning_keeps_the_review_wait(api, created):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    model = Model(_outline_three())
    started = threading.Event()
    release = threading.Event()

    def complete(messages, model_name, effort, **kwargs):
        started.set()
        assert release.wait(35)
        return model.complete(messages, model_name, effort, **kwargs)

    response = _start(user, review_outline=True)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    async def disconnect():
        assert await anyio.to_thread.run_sync(started.wait, 35)
        threading.Timer(0.2, release.set).start()
        return {"type": "http.disconnect"}

    with patched_model(model), patch.object(recipe_runner, "complete", complete):
        events = anyio.run(_consume, response, disconnect)
        review = note_routes.get_outline_review("test-task", user)

    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.AWAITING_OUTLINE_REVIEW, events
    assert review["task_id"] == task_id
    assert [chapter["title"] for chapter in review["outline"]["chapters"]] == ["Intro", "Graphs", "Extra"]
    assert model.counts() == (1, 0, 0)


def test_single_mode_disconnect_finishes_the_note(api, created, monkeypatch):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda _user, _task: str(folder))
    previous_note = (folder / "note.md").read_bytes()
    started = threading.Event()
    release = threading.Event()

    def fake_stream(**_kwargs):
        yield "## Intro\n\n"
        started.set()
        assert release.wait(35)
        yield "single body\n"
        yield "[DONE]"

    response = _start(user, mode="single")
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    async def disconnect():
        assert await anyio.to_thread.run_sync(started.wait, 35)
        threading.Timer(0.2, release.set).start()
        return {"type": "http.disconnect"}

    with (
        patch.object(streaming, "generate_markdown_note_stream", fake_stream),
        patch.object(streaming, "capture_error") as capture,
    ):
        events = anyio.run(_consume, response, disconnect)
    capture.assert_not_called()
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED, events
    body = (folder / "note.md").read_text(encoding="utf-8")
    assert "single body" in body
    assert body.encode() != previous_note


def test_progress_follows_chapters_and_a_cancelled_task_keeps_its_status(api, created):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    outline = {
        "type": "outline",
        "lecture_title": "L",
        "chapters": [
            {"id": 1, "title": "Intro", "summary": "", "max_chars": 10},
            {"id": 2, "title": "Graphs", "summary": "", "max_chars": 10},
            {"id": 3, "title": "Extra", "summary": "", "max_chars": 10},
        ],
    }
    pipeline_events = [
        outline,
        {"type": "chapter_done", "chapter_id": 1, "status": "done", "chars": 1, "rewrite_rounds": 0},
        {"type": "chapter_done", "chapter_id": 2, "status": "done", "chars": 1, "rewrite_rounds": 0},
        {"type": "chapter_done", "chapter_id": 3, "status": "done", "chars": 1, "rewrite_rounds": 0},
        {"type": "stage", "stage": "merge"},
        {"type": "stage", "stage": "repair"},
    ]

    def fake_pipeline(task_folder, model, **kwargs):
        for event in pipeline_events:
            kwargs["on_event"](event)
        return "# L\n\n## Intro\n\nIntro body", None

    def new_task() -> str:
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=regen.MODEL,
            original_filename="progress",
            clerk_user_id=user.clerk_user_id,
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=5)
        return task.id

    def run_stream(task_id: str) -> list[tuple[dict, int | None, str | None]]:
        stream = streaming.generate_chaptered_note_stream_sse(
            task_folder=str(folder),
            model=regen.MODEL,
            language="English",
            provider="",
            task_id=task_id,
            username=username,
            clerk_user_id=user.clerk_user_id,
            base_version=0,
        )
        seen = []
        with (
            patch.object(streaming, "generate_chaptered_note", side_effect=fake_pipeline),
            patch.object(streaming, "_resolve_stream_provider", return_value="builtin"),
            patch.object(streaming, "_find_note_md_file", return_value="note.md"),
            patch.object(streaming.note_store, "save_note"),
        ):
            for chunk in stream:
                if not chunk.startswith("data: "):
                    continue
                saved = task_manager.get_task(task_id)
                seen.append((json.loads(chunk[6:]), saved.progress, saved.current_step))
        return seen

    live_task_id = new_task()
    states = run_stream(live_task_id)
    assert states[0][0]["type"] == "start" and states[0][1:] == (5, "outline")
    assert next((progress, step) for event, progress, step in states if event["type"] == "outline") == (
        20,
        "chapters",
    )
    chapter_progress = [
        progress for event, progress, step in states if event["type"] == "chapter_done"
    ]
    assert chapter_progress == [41, 63, 85]
    assert [
        (progress, step) for event, progress, step in states if event["type"] == "stage"
    ] == [(88, "finalizing"), (94, "finalizing")]
    assert task_manager.get_task(live_task_id).status == TaskStatus.COMPLETED
    assert task_manager.get_task(live_task_id).progress == 100

    cancelled_task_id = new_task()
    task_manager.update_task_status(cancelled_task_id, TaskStatus.CANCELLED)
    events = run_stream(cancelled_task_id)
    saved = task_manager.get_task(cancelled_task_id)
    assert saved.status == TaskStatus.CANCELLED
    assert saved.progress == 5 and saved.current_step is None
    assert events[-1][0] == {"type": "error", "message": "Task was deleted or cancelled"}


def test_deleting_a_note_during_outline_stops_all_chapters(authenticated_client_with_user, created):
    client, username = authenticated_client_with_user
    user = CurrentUser(f"clerk_{username}", username, "user")
    _slides_folder(Path(resolve_user_task_folder(username, "test-task")))
    model = Model(_outline_three())
    response = _start(user)
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)

    def delete_during_outline(*args, **kwargs):
        client.delete("/api/html_notes/task/test-task").raise_for_status()
        assert task_manager.get_task(task_id, strict=True) is None
        return model.complete(*args, **kwargs)

    with patched_model(model), patch.object(recipe_runner, "complete", delete_during_outline):
        events = anyio.run(_consume, response)
    assert model.counts() == (1, 0, 0)
    assert events[-1] == {"type": "error", "message": "Task was deleted or cancelled"}


def test_stop_while_waiting_for_a_source_task(api, created):
    client, username, folder = api
    user = CurrentUser(f"clerk_{username}", username, "user")
    slides_task = regen._seed_slides_source_task(client, username, folder)
    created.append(slides_task.id)
    catalog = client.get(regen.CATALOG_URL).raise_for_status().json()
    response = note_routes.regenerate_note_stepwise(
        "test-task", regen._plan(catalog, {"slides", "chapter:1", "chapter:2"}),
        regen.MODEL, "English", "", user,
    )
    task_id = response.headers["X-Task-Id"]
    created.append(task_id)
    slides_dir = folder / "slides_img"
    parts = folder / "note_parts"
    previous_slides = {
        p.relative_to(slides_dir): p.read_bytes() for p in slides_dir.rglob("*") if p.is_file()
    }
    previous_pdf = (folder / "slides.pdf").read_bytes()
    previous_note = (folder / "note.md").read_bytes()
    previous_parts = {p.relative_to(parts): p.read_bytes() for p in parts.rglob("*") if p.is_file()}
    dispatched = threading.Event()
    source_ids: list[str] = []
    times: dict[str, float] = {}

    def pending_dispatch(**kwargs):
        source_ids.append(kwargs["task_id"])
        created.append(kwargs["task_id"])
        task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=10)
        dispatched.set()

    def cancel_request():
        assert dispatched.wait(35)
        times["request"] = time.monotonic()
        client.post(f"/api/file_parser/task/{task_id}/cancel").raise_for_status()

    with (
        patch.object(stepwise, "dispatch_slides_task", side_effect=pending_dispatch),
        patch.object(stepwise, "stop_dispatched_task") as stop,
        patch.object(recipe_runner, "run_agent_stream") as write,
        patch.object(recipe_runner, "complete") as complete,
        patch.object(streaming, "capture_error") as capture,
        patch.object(streaming.note_store, "save_note") as save,
    ):
        canceller = threading.Thread(target=cancel_request, daemon=True)
        canceller.start()
        events = anyio.run(_consume, response)
        canceller.join(timeout=10)
        times["stop"] = time.monotonic()

    assert not canceller.is_alive()
    assert events[-1] == {"type": "error", "message": "Task was deleted or cancelled"}
    assert times["stop"] - times["request"] < 10
    assert len(source_ids) == 1
    assert stop.call_args.args[0].id == source_ids[0]
    assert task_manager.get_task(source_ids[0]).status == TaskStatus.CANCELLED
    assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED
    write.assert_not_called()
    complete.assert_not_called()
    capture.assert_not_called()
    save.assert_not_called()
    assert (folder / "note.md").read_bytes() == previous_note
    assert (folder / "slides.pdf").read_bytes() == previous_pdf
    assert {
        p.relative_to(slides_dir): p.read_bytes() for p in slides_dir.rglob("*") if p.is_file()
    } == previous_slides
    assert {p.relative_to(parts): p.read_bytes() for p in parts.rglob("*") if p.is_file()} == previous_parts


@pytest.mark.parametrize(
    ("stage", "error"), [("chapter", GatewayNotFoundError), ("repair", EndpointNotConfiguredError)]
)
def test_hosted_endpoint_refusal_stops_generation(tmp_path, created_test_user, monkeypatch, stage, error):
    assert endpoints.settings.is_hosted_mode
    monkeypatch.setattr("app.gateway.endpoints.validate_provider_base_url", lambda url: url)
    model = Model(_outline_three())
    calls = []

    def stream(payload, on_event, *, env, **kwargs):
        current = "repair" if "edit_block" in payload["tools"] else "chapter"
        calls.append(current)
        if current != stage or len(calls) == 1:
            return model.stream(payload, on_event, env=env, **kwargs)
        assert len(calls) == (2 if stage == "chapter" else 4), "continued after Endpoint refusal"
        builtin = endpoints._hosted_endpoints()[0]
        disabled = replace(builtin, enabled=False) if error is GatewayNotFoundError else replace(builtin, api_key="")
        monkeypatch.setattr(endpoints, "_hosted_endpoints", lambda: [disabled])
        token = env["GATEWAY_API_KEY"]
        try:
            with httpx.Client(trust_env=False) as client:
                response = client.post(
                    f"{env['GATEWAY_BASE_URL']}/chat/completions",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"model": regen.MODEL, "messages": [{"role": "user", "content": "Write"}]},
                )
            assert response.status_code == error.status_code
        finally:
            release_agent(token)
        raise AgentBridgeError("Agent CLI could not finish")

    with (
        patch.object(recipe_runner, "complete", model.complete),
        patch.object(recipe_runner, "run_agent_stream", stream),
        patch.object(render_check, "_run_check", regen._repair_check),
        pytest.raises(error),
    ):
        generate_chaptered_note(
            _slides_folder(tmp_path), regen.MODEL, provider="builtin", clerk_user_id=f"clerk_{created_test_user}",
            concurrency=1, retry_wait=0, convert_images=False,
        )
    assert calls == (["chapter"] * 2 if stage == "chapter" else ["chapter"] * 3 + ["repair"])
    assert not (tmp_path / "note.md").exists()


def test_stepwise_rollback_finishes_before_the_next_generation(authenticated_client_with_user, created, monkeypatch):
    client, username = authenticated_client_with_user
    user = CurrentUser(f"clerk_{username}", username, "user")
    folder = Path(resolve_user_task_folder(username, "test-task"))
    _slides_folder(folder)
    model = Model(_outline_three())
    paused = threading.Event()
    resume = threading.Event()
    lock = recipe_runner.paid_stage_lock
    save = streaming.note_store.save_note
    discard = stepwise.discard_outputs

    def pause_rollback(*args, **kwargs):
        if not paused.is_set():
            paused.set()
            assert resume.wait(60)
        return discard(*args, **kwargs)

    def fail_first_save(*args, **kwargs):
        if not paused.is_set():
            raise OSError("save failed")
        return save(*args, **kwargs)

    def observe_wait(*args, **kwargs):
        if kwargs.get("wait") and paused.is_set():
            resume.set()
        return lock(*args, **kwargs)

    def write(payload, on_event, **kwargs):
        output = model.stream(payload, on_event, **kwargs)
        draft = Path(payload["tool_context"]["draft_path"])
        output["final_text"] = draft.read_text() + (" SECOND" if paused.is_set() else " FIRST")
        return output

    with (
        patched_model(model),
        patch.object(recipe_runner, "run_agent_stream", write),
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        monkeypatch.setattr(recipe_runner, "paid_stage_lock", observe_wait)
        initial = _start(user)
        created.append(initial.headers["X-Task-Id"])
        assert anyio.run(_consume, initial)[-1]["type"] == "done"
        plan = regen._plan(client.get(regen.CATALOG_URL).raise_for_status().json(), {"chapter:1"})
        first = note_routes.regenerate_note_stepwise("test-task", plan, regen.MODEL, "English", "", user)
        monkeypatch.setattr(stepwise, "discard_outputs", pause_rollback)
        monkeypatch.setattr(streaming.note_store, "save_note", fail_first_save)
        created.append(first.headers["X-Task-Id"])
        pending = pool.submit(anyio.run, _consume, first)
        try:
            assert paused.wait(60)
            other = note_routes.generate_note_stream(
                "test-task", regen.MODEL, language="中文", provider="", mode="chaptered",
                review_outline=False, current_user=user,
            )
            created.append(other.headers["X-Task-Id"])
            second = pool.submit(anyio.run, _consume, other)
            second.add_done_callback(lambda _: resume.set())
            assert second.result(timeout=60)[-1]["type"] == "done"
        finally:
            resume.set()
        assert pending.result(timeout=60)[-1]["type"] == "error"
    store = get_artifact_store()
    head = store.head(workspace_for_task_folder(str(folder)), "note.chapter", "ch_01")
    body = (folder / "note.md").read_text()
    part = (folder / "note_parts/ch_01.md").read_text()
    artifact = store.read_text(head)
    assert ("SECOND" in body, "SECOND" in part, "SECOND" in artifact) == (True, True, True)
    assert part == artifact
