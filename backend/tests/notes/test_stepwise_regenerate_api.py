"""Stepwise regeneration API: catalog, plan validation, duplicate guard and failure semantics."""

import hashlib
import json
import re
import shutil
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import note_routes
from app.document_parsing import streaming as streaming_mod
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.kernel import recipe_runner
from app.learning.suggestion_tasks import disable_suggestions
from app.note_generation.chaptered import render_check
from app.note_generation.chaptered.models import Chapter, ChapterResult, Outline, Usage
from app.note_generation.chaptered.writer import GenerationCancelled
from app.note_generation.stepwise import pipeline as stepwise_mod
from app.note_generation.stepwise.plan import RegeneratePlan, load_regeneration_context
from app.notes import source_materials, source_materials_state
from app.shared import path_helper, storage_utils
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import build_s3_key
from app.shared.s3_service import S3Service
from app.shared.user_paths import resolve_user_task_folder
from app.transcription.settings_service import TranscriptionSelection
from tests.note_generation.test_chaptered_writer import TEXTS, StreamingFakeAgent, _outline, _outline_reply
from tests.pdf_factory import make_pdf

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

CATALOG_URL = "/api/file_parser/notes/test-task/regenerate"
STREAM_URL = "/api/file_parser/generate-note-stream/notes/test-task/regenerate"
MODEL = "gpt-6-luna"
SLIDES_MODEL = "gpt-4o-mini"


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)


def _events(response) -> list[dict]:
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def _wait_until_stopped(should_stop, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while not should_stop() and time.monotonic() < deadline:
        time.sleep(0.01)
    return should_stop()


def _chaptered_folder(tmp_path):
    folder = tmp_path / "task" / "test-task"
    (folder / "slides_img").mkdir(parents=True)
    (folder / "slides_img" / "all_pages.json").write_text(
        json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
    )
    parts = folder / "note_parts"
    parts.mkdir()
    (parts / "outline.json").write_text(_outline().model_dump_json(), encoding="utf-8")
    for cid, md in {1: "## Intro\n\nold intro", 2: "## Graphs\n\nold graphs"}.items():
        (parts / f"ch_{cid:02d}.md").write_text(md, encoding="utf-8")
        meta = ChapterResult(chapter_id=cid, status="done", chars=len(md), model="m", input_sha256="old")
        (parts / f"ch_{cid:02d}.meta.json").write_text(meta.model_dump_json(), encoding="utf-8")
    (parts / "run.json").write_text(
        json.dumps({"models": {"writer": MODEL}, "language": "English"}), encoding="utf-8"
    )
    (folder / "note.md").write_text("# Previous note\n\nold content", encoding="utf-8")
    return folder


@pytest.fixture
def folder(test_data_dir):
    return _chaptered_folder(test_data_dir)


@pytest.fixture
def created():
    ids: list[str] = []
    yield ids
    with Session(engine) as session:
        for task_id in ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.fixture
def source_endpoints(monkeypatch, configured_platform_provider):
    from app.llm import endpoint_config_service as endpoints

    builtin = endpoints._hosted_endpoints()[0]
    sources = [
        endpoints.replace(builtin, endpoint_id=f"saved-{kind}-provider", is_active=False, is_system=False)
        for kind in ("slides", "recording")
    ]
    monkeypatch.setattr(endpoints, "list_endpoint_configs", lambda _: [builtin, *sources])


def _agent_env(run):
    return {
        "GATEWAY_API_KEY": run.options.clerk_user_id or "hosted-test-key",
        "GATEWAY_BASE_URL": "http://127.0.0.1:43123/v1",
    }


@pytest.fixture
def api(authenticated_client_with_user, folder, monkeypatch):
    client, username = authenticated_client_with_user

    def resolve(user: str, task_folder: str) -> str:
        if user == username and task_folder == "test-task":
            return str(folder)
        raise HTTPException(status_code=404, detail="Task folder not found")

    # Tests replace this again through `monkeypatch`; one undo stack restores the original last.
    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", resolve)
    with patch.object(recipe_runner.RecipeRun, "agent_env", _agent_env):
        yield client, username, folder


def _plan(catalog: dict, regenerate: set[str]) -> str:
    steps = []
    for step in catalog["steps"]:
        action = "regenerate" if step["id"] in regenerate else "keep"
        if action == "keep" and not step["can_keep"]:
            action = "regenerate"
        if action == "regenerate" and not step["can_regenerate"]:
            action = "keep"
        steps.append({"id": step["id"], "action": action})
    return json.dumps({"steps": steps})


def _post(client, plan: str, *, model: str = MODEL, **extra):
    data = {"plan": plan, "model": model}
    data.update(extra)
    return client.post(STREAM_URL, data=data)


def _save_note_to(folder):
    def fake_save(_username, _task_id, content, *, file_name="note.md", **_kwargs):
        (folder / file_name).write_text(content, encoding="utf-8")
        return SimpleNamespace(version=1, file_name=file_name)

    return fake_save


def _chapter_for_payload(folder, payload) -> Chapter:
    draft_path = payload["tool_context"]["draft_path"]
    match = re.search(r"ch_(\d+)/", draft_path)
    assert match, draft_path
    chapter_id = int(match.group(1))
    outline_path = Path(folder) / "note_parts" / "outline.json"
    outline = Outline.model_validate_json(outline_path.read_text(encoding="utf-8"))
    return next(chapter for chapter in outline.chapters if chapter.id == chapter_id)


def _done_chapter_writer(folder, usage_tokens: int = 15):
    def stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
        chapter = _chapter_for_payload(folder, payload)
        markdown = f"## {chapter.title}\n\nnew {chapter.title.lower()}"
        Path(payload["tool_context"]["draft_path"]).write_text(markdown, encoding="utf-8")
        return {
            "final_text": "DONE",
            "steps": [],
            "usage": {"input_tokens": max(0, usage_tokens - 5), "output_tokens": 5},
        }

    return stream


def _fallback_chapter_writer(folder):
    def stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
        raise AgentBridgeError("401 Unauthorized")

    return stream


def _repair_check(payload, timeout_for=None, **kwargs):
    if "markdown" in payload:
        return {"blocks": [{"id": "block", "text": payload["markdown"], "gap": ""}], "issues": []}
    issues = [
        {"block_id": block["id"], "kind": "render", "message": "broken", "source": block["text"]}
        for block in payload["blocks"]
        if "<!-- repaired -->" not in block["text"]
    ]
    return {"issues": issues}


def _repair_stream(suffix: str = "\n<!-- repaired -->", calls: list[dict] | None = None):
    def stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
        if calls is not None:
            calls.append(payload)
        document = payload["tool_context"]["document"]
        blocks = []
        for block in document["blocks"]:
            text = block["text"]
            if block["id"] in document["editable"]:
                text = text + suffix
            blocks.append({**block, "text": text})
        return {
            "final_text": "",
            "steps": [],
            "usage": {"input_tokens": 2, "output_tokens": 3},
            "tool_context": {"document": {"blocks": blocks, "editable": document["editable"]}},
        }

    return stream


class TestCatalog:
    def test_lists_every_pipeline_step_with_source_reads_and_dependencies(self, api):
        client, _username, _folder = api

        response = client.get(CATALOG_URL)

        assert response.status_code == 200
        body = response.json()
        assert body["mode"] == "chaptered"
        assert body["note_model"] is None and body["language"] == "English"
        assert body["writer"] is None
        steps = {step["id"]: step for step in body["steps"]}
        assert list(steps) == ["slides", "outline", "chapter:1", "chapter:2", "repair"]
        assert steps["slides"]["reads"] == ["slides"]
        assert steps["slides"]["can_keep"] is True and steps["slides"]["can_regenerate"] is False
        assert steps["slides"]["provider"] is None
        assert steps["outline"]["reads"] == ["slides"]
        assert steps["outline"]["depends_on"] == ["slides"]
        assert steps["chapter:2"]["depends_on"] == ["outline", "slides"]
        assert steps["repair"]["depends_on"] == ["outline", "chapter:1", "chapter:2"]
        assert steps["chapter:1"]["can_keep"] is True

    @pytest.mark.usefixtures("self_hosted_edition")
    def test_self_hosted_source_steps_regenerate_without_a_recorded_model(self, tmp_path):
        folder = tmp_path / "self-hosted-task"
        (folder / "slides_img").mkdir(parents=True)
        (folder / "note.md").write_text("# Note\n\nBody", encoding="utf-8")
        (folder / "slides_img" / "page_001.png").write_bytes(b"png")
        (folder / "recording.mp4").write_bytes(b"video")

        steps = {
            step.id: step
            for step in load_regeneration_context(str(folder), "clerk_testuser").catalog.steps
        }

        assert steps["slides"].can_regenerate is True
        assert steps["slides"].model is None
        assert steps["screenshots"].can_regenerate is True
        assert steps["screenshots"].model is None

    def test_catalog_reports_whether_suggestions_are_enabled(self, api):
        client, username, folder = api
        clerk_user_id = f"clerk_{username}"

        assert client.get(CATALOG_URL).json()["suggest_points"] is True
        assert load_regeneration_context(str(folder), clerk_user_id).catalog.suggest_points is True

        disable_suggestions(clerk_user_id, "test-task")

        assert client.get(CATALOG_URL).json()["suggest_points"] is False
        assert load_regeneration_context(str(folder), clerk_user_id).catalog.suggest_points is False

    def test_writer_is_the_newest_successful_writer_task(self, api, created):
        client, username, _folder = api
        clerk_user_id = f"clerk_{username}"
        start = datetime(2026, 1, 1, 10, 0, 0)
        tasks = [
            ("older-writer", 0, TaskStatus.COMPLETED, "older-model", "older-source"),
            ("newer-writer", 5, TaskStatus.COMPLETED, "new-model", "new-source"),
            ("failed-writer", 10, TaskStatus.FAILED, "failed-model", "failed-source"),
        ]
        for task_id, minutes, status, model, provider in tasks:
            created.append(task_id)
            with Session(engine) as session:
                session.add(
                    TaskJob(
                        id=task_id,
                        clerk_user_id=clerk_user_id,
                        type=TaskType.NOTE_GENERATION.value,
                        status=status.value,
                        model=model,
                        original_filename="note generation",
                        short_id="test-task",
                        progress=100,
                        result={"note_selection": {"model": model, "provider": provider}},
                        created_at=start + timedelta(minutes=minutes),
                        updated_at=start + timedelta(minutes=minutes),
                    )
                )
                session.commit()

        response = client.get(CATALOG_URL)

        assert response.status_code == 200
        assert response.json()["writer"] == {"model": "new-model", "provider": "new-source"}
        assert response.json()["note_model"] == "new-model"

    def test_other_users_note_is_404(self, api):
        client, _username, _folder = api
        with patch.object(
            note_routes,
            "resolve_task_folder_or_raise",
            side_effect=HTTPException(status_code=404, detail="Task folder not found"),
        ):
            assert client.get(CATALOG_URL).status_code == 404
            assert _post(client, json.dumps({"steps": []})).status_code == 404

    def test_folder_without_a_note_is_404(self, api):
        client, _username, folder = api
        (folder / "note.md").unlink()

        response = client.get(CATALOG_URL)

        assert response.status_code == 404
        assert "no note" in response.json()["detail"].lower()


class TestDisconnect:
    def _start_task(self, username: str, created: list[str]):
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=MODEL,
            original_filename="regenerate",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=1)
        return task

    def _stream(self, folder, ctx, plan, username: str, task_id: str):
        return streaming_mod.generate_stepwise_note_stream_sse(
            base_version=0,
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

    @staticmethod
    def _wait_worker_stopped() -> None:
        for _ in range(200):
            if not any(
                thread.name == "stepwise-regenerate" and thread.is_alive()
                for thread in threading.enumerate()
            ):
                return
            threading.Event().wait(0.01)
        pytest.fail("stepwise worker did not finish")

    def test_stream_close_runs_in_the_threadpool_while_starlette_serves_the_response(self):
        import asyncio

        loop_threads: list[int] = []
        close_threads: list[int] = []
        release = threading.Event()
        close_finished = threading.Event()
        ticked_while_closing: list[bool] = []
        closed_before_return: list[bool] = []

        def sync_stream():
            try:
                yield "data: first\n\n"
                while True:
                    time.sleep(0.01)
                    yield "data: more\n\n"
            except GeneratorExit:
                close_threads.append(threading.get_ident())
                release.wait(2)
                close_finished.set()
                raise

        async def run() -> None:
            loop_threads.append(threading.get_ident())
            disconnect = asyncio.Event()

            async def receive():
                await disconnect.wait()
                return {"type": "http.disconnect"}

            async def send(message):
                if message["type"] == "http.response.body" and message.get("body"):
                    disconnect.set()

            async def ticker() -> None:
                await asyncio.sleep(0.05)
                ticked_while_closing.append(not close_finished.is_set())

            async def release_close() -> None:
                for _ in range(200):
                    if close_threads:
                        break
                    await asyncio.sleep(0.01)
                await asyncio.sleep(0.05)
                release.set()

            scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}}
            ticker_task = asyncio.create_task(ticker())
            release_task = asyncio.create_task(release_close())
            await streaming_mod.SyncStreamingResponse(sync_stream())(scope, receive, send)
            closed_before_return.append(close_finished.is_set())
            await ticker_task
            await release_task

        asyncio.run(run())

        assert loop_threads
        assert len(close_threads) == 1
        assert close_threads[0] != loop_threads[0]
        assert ticked_while_closing == [True]
        assert closed_before_return == [True]

    def test_sync_streaming_response_closes_the_stream_when_iteration_fails(self):
        import asyncio

        loop_threads: list[int] = []
        close_threads: list[int] = []

        def sync_stream():
            try:
                yield "data: first\n\n"
                raise RuntimeError("stream failed")
            finally:
                close_threads.append(threading.get_ident())

        async def run() -> None:
            loop_threads.append(threading.get_ident())
            never = asyncio.Event()

            async def receive():
                await never.wait()
                return {"type": "http.disconnect"}

            async def send(_message):
                return None

            scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}}
            with pytest.raises(RuntimeError, match="stream failed"):
                await streaming_mod.SyncStreamingResponse(sync_stream())(scope, receive, send)

        asyncio.run(run())

        assert loop_threads
        assert len(close_threads) == 1
        assert close_threads[0] != loop_threads[0]

    def test_sync_streaming_response_closes_the_stream_on_asgi_24_disconnect(self):
        import asyncio

        from starlette.requests import ClientDisconnect

        loop_threads: list[int] = []
        close_threads: list[int] = []
        release = threading.Event()
        close_finished = threading.Event()
        ticked_while_closing: list[bool] = []
        closed_before_return: list[bool] = []

        def sync_stream():
            try:
                while True:
                    time.sleep(0.01)
                    yield "data: chunk\n\n"
            except GeneratorExit:
                close_threads.append(threading.get_ident())
                release.wait(2)
                close_finished.set()
                raise

        async def run() -> None:
            loop_threads.append(threading.get_ident())
            never = asyncio.Event()

            async def receive():
                await never.wait()
                return {"type": "http.disconnect"}

            async def send(message):
                if message["type"] == "http.response.body" and message.get("body"):
                    raise OSError("client disconnected")

            async def ticker() -> None:
                await asyncio.sleep(0.05)
                ticked_while_closing.append(not close_finished.is_set())

            async def release_close() -> None:
                for _ in range(200):
                    if close_threads:
                        break
                    await asyncio.sleep(0.01)
                await asyncio.sleep(0.05)
                release.set()

            scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}}
            ticker_task = asyncio.create_task(ticker())
            release_task = asyncio.create_task(release_close())
            with pytest.raises(ClientDisconnect):
                await streaming_mod.SyncStreamingResponse(sync_stream())(scope, receive, send)
            closed_before_return.append(close_finished.is_set())
            await ticker_task
            await release_task

        asyncio.run(run())

        assert loop_threads
        assert len(close_threads) == 1
        assert close_threads[0] != loop_threads[0]
        assert ticked_while_closing == [True]
        assert closed_before_return == [True]

    def test_disconnect_before_the_worker_starts_fails_the_task(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        stream = self._stream(folder, ctx, plan, username, task.id)

        with patch.object(streaming_mod, "run_stepwise_regeneration") as run:
            assert next(stream).startswith("data: ")
            stream.close()

        run.assert_not_called()
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "Connection lost" in (saved.error_message or "")

    def test_disconnect_waits_for_the_failed_status_write(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        started = threading.Event()
        write_started = threading.Event()
        release_write = threading.Event()
        real_mark = streaming_mod._mark_task_failed_on_disconnect

        def slow_mark(task_id: str, label: str) -> None:
            write_started.set()
            assert release_write.wait(2)
            real_mark(task_id, label)

        def slow_run(_ctx, _plan, *, on_event, should_stop, **_kwargs):
            started.set()
            on_event({"type": "step_start", "step_id": "chapter:1", "kind": "chapter", "title": "C"})
            assert _wait_until_stopped(should_stop)
            return stepwise_mod.StepwiseResult(
                updated=False, markdown=None, tokens=0, rollback=None
            )

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "_STEPWISE_CANCEL_WAIT_SECONDS", 2.0, create=True),
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=slow_run),
            patch.object(streaming_mod, "_mark_task_failed_on_disconnect", side_effect=slow_mark),
        ):
            assert next(stream).startswith("data: ")
            assert next(stream).startswith("data: ")
            assert started.is_set()
            close_thread = threading.Thread(target=stream.close)
            close_thread.start()
            try:
                assert write_started.wait(2)
                assert close_thread.is_alive()
            finally:
                release_write.set()
            close_thread.join(2)

        assert not close_thread.is_alive()
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "Connection lost" in (saved.error_message or "")

    def test_disconnect_timeout_marks_task_failed_and_worker_still_restores_artifacts(
        self, api, created
    ):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        parts = folder / "note_parts"
        old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
        new_ch1 = "## Intro\n\nnew intro"
        started = threading.Event()
        release = threading.Event()
        rolled_back = threading.Event()
        rollbacks: list[int] = []

        def slow_run(_ctx, _plan, *, on_event, **_kwargs):
            (parts / "ch_01.md").write_text(new_ch1, encoding="utf-8")

            def rollback() -> None:
                rollbacks.append(1)
                (parts / "ch_01.md").write_text(old_ch1, encoding="utf-8")
                rolled_back.set()

            on_event({"type": "step_start", "step_id": "chapter:1", "kind": "chapter", "title": "C"})
            started.set()
            assert release.wait(5)
            return stepwise_mod.StepwiseResult(
                updated=True,
                markdown="# New note\n\nnew content",
                tokens=0,
                rollback=rollback,
            )

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "_STEPWISE_CANCEL_WAIT_SECONDS", 0.1, create=True),
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=slow_run),
        ):
            assert next(stream).startswith("data: ")
            assert next(stream).startswith("data: ")
            assert started.is_set()
            stream.close()
            try:
                saved = task_manager.get_task(task.id)
                assert saved.status == TaskStatus.FAILED
                assert "Connection lost" in (saved.error_message or "")
                assert (parts / "ch_01.md").read_text(encoding="utf-8") == new_ch1
            finally:
                release.set()
            assert rolled_back.wait(2)

        assert rollbacks == [1]
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"

    def test_disconnect_before_consuming_worker_result_restores_chapter_snapshot(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        parts = folder / "note_parts"
        old_outline = (parts / "outline.json").read_text(encoding="utf-8")
        old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
        old_ch2 = (parts / "ch_02.md").read_text(encoding="utf-8")
        real_run = streaming_mod.run_stepwise_regeneration
        result_ready = threading.Event()
        rollbacks: list[int] = []

        def wrapped_run(*args, **kwargs):
            result = real_run(*args, **kwargs)
            original_rollback = result.rollback
            assert original_rollback is not None

            def counted_rollback() -> None:
                rollbacks.append(1)
                original_rollback()

            result.rollback = counted_rollback
            result_ready.set()
            return result

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=wrapped_run),
            patch.object(
                recipe_runner,
                "run_agent_stream",
                side_effect=_done_chapter_writer(folder, usage_tokens=6),
            ),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            assert next(stream).startswith("data: ")
            assert next(stream).startswith("data: ")
            assert result_ready.wait(5)
            self._wait_worker_stopped()
            assert (parts / "ch_01.md").read_text(encoding="utf-8") != old_ch1
            stream.close()
            for _ in range(100):
                if task_manager.get_task(task.id).status == TaskStatus.FAILED:
                    break
                threading.Event().wait(0.02)

        save.assert_not_called()
        assert rollbacks == [1]
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "Connection lost" in (saved.error_message or "")
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        assert (parts / "outline.json").read_text(encoding="utf-8") == old_outline
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1
        assert (parts / "ch_02.md").read_text(encoding="utf-8") == old_ch2

    def test_event_loop_error_cancels_worker_and_rolls_back_once(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        cancelled_seen = threading.Event()
        rolled_back = threading.Event()
        rollbacks: list[int] = []
        original_update = task_manager.update_task_status

        def rollback() -> None:
            rollbacks.append(1)
            rolled_back.set()

        def quick_run(_ctx, _plan, *, on_event, should_stop, **_kwargs):
            on_event({"type": "step_start", "step_id": "chapter:1", "kind": "chapter", "title": "C"})
            assert _wait_until_stopped(should_stop)
            cancelled_seen.set()
            return stepwise_mod.StepwiseResult(
                updated=True,
                markdown="# New note\n\nnew content",
                tokens=0,
                rollback=rollback,
            )

        def failing_progress(task_id, status, **kwargs):
            if status == TaskStatus.PROCESSING:
                raise RuntimeError("progress write failed")
            return original_update(task_id, status, **kwargs)

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=quick_run),
            patch.object(task_manager, "update_task_status", side_effect=failing_progress),
        ):
            assert next(stream).startswith("data: ")
            assert next(stream).startswith("data: ")
            stream.close()
            assert cancelled_seen.wait(2)
            assert rolled_back.wait(2)

        assert rollbacks == [1]
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "progress write failed" in (saved.error_message or "")
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"

    def test_disconnect_rollback_error_still_marks_the_task_failed(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        rollbacks: list[int] = []

        def failing_rollback() -> None:
            rollbacks.append(1)
            raise RuntimeError("restore failed")

        def quick_run(_ctx, _plan, *, on_event, **_kwargs):
            on_event({"type": "step_start", "step_id": "chapter:1", "kind": "chapter", "title": "C"})
            return stepwise_mod.StepwiseResult(
                updated=True,
                markdown="# New note\n\nnew content",
                tokens=0,
                rollback=failing_rollback,
            )

        stream = self._stream(folder, ctx, plan, username, task.id)
        with patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=quick_run):
            assert next(stream).startswith("data: ")
            assert next(stream).startswith("data: ")
            self._wait_worker_stopped()
            stream.close()
            for _ in range(100):
                if task_manager.get_task(task.id).status == TaskStatus.FAILED:
                    break
                threading.Event().wait(0.02)

        assert rollbacks == [1]
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "Connection lost" in (saved.error_message or "")
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"

    def test_save_failure_rollback_error_keeps_the_save_error(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        rollbacks: list[int] = []

        def failing_rollback() -> None:
            rollbacks.append(1)
            raise RuntimeError("restore failed")

        def quick_run(_ctx, _plan, **_kwargs):
            return stepwise_mod.StepwiseResult(
                updated=True,
                markdown="# New note\n\nnew content",
                tokens=0,
                rollback=failing_rollback,
            )

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=quick_run),
            patch.object(
                streaming_mod.note_store, "save_note", side_effect=RuntimeError("disk full")
            ),
        ):
            chunks = list(stream)

        events = [json.loads(chunk[6:]) for chunk in chunks if chunk.startswith("data: ")]
        assert [event["type"] for event in events] == ["start", "error"]
        assert "Failed to save note file" in events[-1]["message"]
        assert rollbacks == [1]
        saved = task_manager.get_task(task.id)
        assert saved.status == TaskStatus.FAILED
        assert "Failed to save note file" in (saved.error_message or "")
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"

    def test_disconnect_after_completion_keeps_the_task_completed(self, api, created):
        _client, username, folder = api
        ctx = load_regeneration_context(str(folder), f"clerk_{username}")
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {"chapter:1"})
        )
        task = self._start_task(username, created)
        committed = threading.Event()
        rolled_back = threading.Event()

        def quick_run(_ctx, _plan, **_kwargs):
            return stepwise_mod.StepwiseResult(
                updated=True,
                markdown="# New note\n\nnew content",
                tokens=0,
                commit=committed.set,
                rollback=rolled_back.set,
            )

        stream = self._stream(folder, ctx, plan, username, task.id)
        with (
            patch.object(streaming_mod, "run_stepwise_regeneration", side_effect=quick_run),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            assert next(stream).startswith("data: ")
            assert '"updated": true' in next(stream)
            assert committed.is_set()
            stream.close()

        assert not rolled_back.is_set()
        assert task_manager.get_task(task.id).status == TaskStatus.COMPLETED
        assert (folder / "note.md").read_text() == "# New note\n\nnew content"


class TestPlanValidation:
    def test_malformed_and_unknown_plans_are_422(self, api):
        client, _username, _folder = api
        catalog = client.get(CATALOG_URL).json()
        valid = json.loads(_plan(catalog, {"chapter:2"}))
        unknown = {"steps": [{**valid["steps"][0], "id": "mystery"}, *valid["steps"][1:]]}
        duplicate = {"steps": [valid["steps"][0], valid["steps"][0], *valid["steps"][1:]]}
        missing = {"steps": valid["steps"][1:]}
        all_keep = {"steps": [{**step, "action": "keep"} for step in valid["steps"]]}
        bad_action = {"steps": [{**valid["steps"][0], "action": "delete"}, *valid["steps"][1:]]}
        impossible = {
            "steps": [{**valid["steps"][0], "id": "slides", "action": "regenerate"}, *valid["steps"][1:]]
        }
        with patch.object(recipe_runner, "run_agent_stream") as writer:
            malformed = _post(client, "{not json")
            for payload in (unknown, duplicate, missing, all_keep, bad_action, impossible):
                response = _post(client, json.dumps(payload))
                assert response.status_code == 422, payload

        assert malformed.status_code == 422
        assert "Unknown step id" in _post(client, json.dumps(unknown)).json()["detail"]
        assert "Duplicate step id" in _post(client, json.dumps(duplicate)).json()["detail"]
        assert "missing steps" in _post(client, json.dumps(missing)).json()["detail"]
        assert "at least one step" in _post(client, json.dumps(all_keep)).json()["detail"]
        assert "cannot be regenerated" in _post(client, json.dumps(impossible)).json()["detail"]
        writer.assert_not_called()

    def test_an_unallowed_note_model_is_403(self, api):
        client, _username, _folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})

        with patch.object(recipe_runner, "run_agent_stream") as writer:
            response = _post(client, plan, model="not-a-model")

        assert response.status_code == 403
        writer.assert_not_called()


class TestDuplicateGuard:
    @pytest.mark.parametrize("task_type", [TaskType.NOTE_GENERATION, TaskType.NOTE_STEP])
    def test_an_active_task_blocks_the_run_before_creating_or_calling_anything(self, api, created, task_type):
        client, username, _folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})
        task = task_manager.create_task(
            task_type=task_type,
            model=MODEL,
            original_filename="running",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=30)

        with (
            patch.object(recipe_runner, "run_agent_stream") as writer,
        ):
            response = _post(client, plan)

        assert response.status_code == 409
        assert "already running" in response.json()["detail"]
        writer.assert_not_called()
        assert task_manager.get_task(task.id).status == TaskStatus.PROCESSING

    def test_an_awaiting_outline_review_task_is_superseded_instead_of_blocking(self, api, created):
        client, username, _folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})
        waiting = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=MODEL,
            original_filename="review",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(waiting.id)
        task_manager.update_task_status(waiting.id, TaskStatus.AWAITING_OUTLINE_REVIEW, progress=20)
        with (
            patch.object(recipe_runner, "run_agent_stream", side_effect=_done_chapter_writer(api[2])),
            patch.object(
                streaming_mod.note_store, "save_note", side_effect=_save_note_to(api[2])
            ),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert task_manager.get_task(waiting.id).status == TaskStatus.CANCELLED

    def test_two_concurrent_submits_run_once(self, api, created):
        client, _username, folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})
        other = TestClient(client.app)
        other.cookies.update(client.cookies)
        started = threading.Event()
        release = threading.Event()
        result: dict[str, object] = {}

        def blocking_write(payload, on_event=None, **kwargs):
            started.set()
            assert release.wait(5)
            return _done_chapter_writer(folder, usage_tokens=15)(payload, on_event, **kwargs)

        def first_submit():
            result["response"] = _post(client, plan)

        with (
            patch.object(recipe_runner, "run_agent_stream", side_effect=blocking_write) as writer,
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            thread = threading.Thread(target=first_submit)
            thread.start()
            assert started.wait(5)
            second = _post(other, plan)
            assert second.status_code == 409
            assert "already running" in second.json()["detail"]
            release.set()
            thread.join(timeout=10)
            assert not thread.is_alive()
            response = result["response"]
            assert response.status_code == 200
            created.append(response.headers["X-Task-Id"])
            assert _events(response)[-1]["type"] == "done"
            assert writer.call_count == 1
            assert "new graphs" in (folder / "note.md").read_text(encoding="utf-8")

    def test_a_task_creation_failure_leaves_no_blocking_task(self, api, created):
        client, username, _folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})
        with (
            patch.object(task_manager, "create_task", side_effect=RuntimeError("task store down")),
            patch.object(note_routes, "_on_regeneration_started") as hook,
            patch.object(recipe_runner, "run_agent_stream") as writer,
        ):
            with pytest.raises(RuntimeError, match="task store down"):
                _post(client, plan)
        hook.assert_not_called()
        writer.assert_not_called()
        active = [
            task
            for task in task_manager.get_active_tasks(f"clerk_{username}").values()
            if task.short_id == "test-task"
        ]
        assert active == []


class TestChapterRegeneration:
    def test_note_version_is_read_before_the_regenerate_lock_is_taken(self, api, created):
        client, _username, folder = api
        catalog = client.get(CATALOG_URL).json()
        plan = _plan(catalog, {"chapter:2"})
        steps: list[str] = []

        @contextmanager
        def tracked_lock(*args, **kwargs):
            steps.append("lock_enter")
            yield
            steps.append("lock_exit")

        def tracked_version(_username, _task_id):
            steps.append("read_version")
            return 0

        with (
            patch.object(note_routes, "named_lock", tracked_lock),
            patch.object(note_routes.note_store, "current_note_version", side_effect=tracked_version),
            patch.object(recipe_runner, "run_agent_stream", side_effect=_done_chapter_writer(folder)),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
            patch.object(note_routes, "_on_regeneration_started", return_value=(True, "2026-12-19T00:00:00Z")),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert steps.index("read_version") < steps.index("lock_enter")

    def test_regenerates_only_the_selected_chapter_and_keeps_the_rest(self, api, created):
        client, username, folder = api
        catalog = client.get(CATALOG_URL).json()
        plan = _plan(catalog, {"chapter:2"})
        seen: dict = {}

        def fake_write(payload, on_event=None, **kwargs):
            seen["chapter"] = _chapter_for_payload(folder, payload).id
            return _done_chapter_writer(folder)(payload, on_event, **kwargs)

        def recording_env(run):
            seen["task_id"] = run.options.task_id
            return _agent_env(run)

        with (
            patch.object(recipe_runner.RecipeRun, "agent_env", recording_env),
            patch.object(recipe_runner, "run_agent_stream", side_effect=fake_write) as writer,
            patch.object(recipe_runner, "complete") as outline_gen,
            patch.object(stepwise_mod, "dispatch_slides_task") as slides_agent,
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
            patch.object(note_routes, "_on_regeneration_started", return_value=(True, "2026-12-19T00:00:00Z")) as hook,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert seen["task_id"] == response.headers["X-Task-Id"]
        events = _events(response)
        assert events[0]["type"] == "start"
        done = events[-1]
        assert done["type"] == "done" and done["updated"] is True
        step_done = {e["step_id"]: e["status"] for e in events if e["type"] == "step_done"}
        assert step_done["slides"] == "kept"
        assert step_done["outline"] == "kept"
        assert step_done["chapter:1"] == "kept"
        assert step_done["chapter:2"] == "done"
        chapters = [e for e in events if e["type"] in {"chapter_text", "chapter_done"}]
        assert {e["type"] for e in chapters} == {"chapter_text", "chapter_done"}
        assert all(e["step_id"] == f"chapter:{e['chapter_id']}" for e in chapters)
        assert step_done["repair"] == "kept"
        assert seen["chapter"] == 2
        writer.assert_called_once()
        outline_gen.assert_not_called()
        slides_agent.assert_not_called()
        hook.assert_called_once()
        assert hook.call_args.args[1] == "test-task"
        task = task_manager.get_task(response.headers["X-Task-Id"])
        assert task.status == TaskStatus.COMPLETED
        assert task.result["note_base_version"] == 0
        assert task.result["note_selection"] == {"model": MODEL, "provider": "", "mode": "chaptered"}
        content = (folder / "note.md").read_text(encoding="utf-8")
        assert "old intro" in content and "new graphs" in content
        assert "Previous note" not in content
        # The kept chapter checkpoint stays untouched.
        assert (folder / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"

    def test_regenerated_chapter_cites_current_pdf_hash_and_keeps_the_old_citation(self, api, created):
        client, _username, folder = api
        parts = folder / "note_parts"
        (parts / "ch_01.md").write_text("## Intro\n\nold intro *slides-[aaaa0000_001]", encoding="utf-8")
        (parts / "ch_02.md").write_text("## Graphs\n\nold graphs *slides-[aaaa0000_003]", encoding="utf-8")
        new_pages = {
            f"bbbb1111_{i:03d}": {"detailed_markdown": f"new page {i}"} for i in range(1, 5)
        }
        (folder / "slides_img" / "all_pages.json").write_text(json.dumps(new_pages), encoding="utf-8")
        (folder / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    "bbbb1111": {
                        "original_name": "new.pdf",
                        "hash_name": "new.pdf",
                        "pages": 4,
                        "aliases": ["aaaa0000"],
                    }
                }
            ),
            encoding="utf-8",
        )
        catalog = client.get(CATALOG_URL).json()
        plan = _plan(catalog, {"chapter:2"})
        agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nnew graphs *slides-[aaaa0000_003]"]})

        with (
            patch.object(recipe_runner, "run_agent_stream", agent.stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
            patch.object(note_routes, "_on_regeneration_started", return_value=(True, "2026-12-19T00:00:00Z")),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "done" and events[-1]["updated"] is True
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro *slides-[aaaa0000_001]"
        regenerated = (parts / "ch_02.md").read_text(encoding="utf-8")
        assert "*slides-[bbbb1111_003]" in regenerated and "aaaa0000" not in regenerated
        outline = json.loads((parts / "outline.json").read_text(encoding="utf-8"))
        assert outline["chapters"][1]["slide_keys"] == ["aaaa0000_003", "aaaa0000_004"]
        content = (folder / "note.md").read_text(encoding="utf-8")
        kept_section, regenerated_section = content.split("## Intro", 1)[1].split("## Graphs", 1)
        assert 'data-hash="aaaa0000"' in kept_section
        assert 'data-hash="bbbb1111"' not in kept_section
        assert 'data-hash="bbbb1111"' in regenerated_section
        assert 'data-hash="aaaa0000"' not in regenerated_section

    def test_a_failed_chapter_restores_its_checkpoint_keeps_note_and_names_the_step(self, api, created):
        client, username, folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:2"})

        with (
            patch.object(recipe_runner, "run_agent_stream", side_effect=_fallback_chapter_writer(folder)),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "chapter:2"
        assert events[-1]["step_title"] == "Chapter 2: Graphs"
        assert "401 Unauthorized" in events[-1]["message"]
        save.assert_not_called()
        task = task_manager.get_task(response.headers["X-Task-Id"])
        assert task.status == TaskStatus.FAILED
        assert "Chapter 2: Graphs" in task.error_message
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        assert (folder / "note_parts" / "ch_02.md").read_text(encoding="utf-8") == "## Graphs\n\nold graphs"
        meta = json.loads((folder / "note_parts" / "ch_02.meta.json").read_text(encoding="utf-8"))
        assert meta["input_sha256"] == "old"

    def test_a_top_up_retry_writes_only_the_remaining_chapter(self, api, created, monkeypatch):
        client, _username, folder = api
        monkeypatch.setattr(stepwise_mod, "CONCURRENCY", 1)
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1", "chapter:2"})
        calls: list[int] = []
        writer = _done_chapter_writer(folder, usage_tokens=10)

        def stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
            chapter = _chapter_for_payload(folder, payload)
            calls.append(chapter.id)
            if chapter.id == 2:
                raise AgentBridgeError("402 Payment Required")
            return writer(payload, on_event, timeout=timeout, env=env, cancel_event=cancel_event)

        with (
            patch.object(recipe_runner, "run_agent_stream", side_effect=stream),
            patch("app.gateway.billing.negative_balance", return_value=-1.0),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "chapter:2"
        assert "Insufficient token balance" in events[-1]["message"]
        assert calls == [1, 2]
        save.assert_not_called()
        draft = folder / ".regenerate"
        assert (draft / "ch_01.meta.json").exists()
        assert not (draft / "ch_02.meta.json").exists()

        retry_agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\ntopped up graphs"]})
        with (
            patch.object(recipe_runner, "run_agent_stream", retry_agent.stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            retry = _post(client, plan)
        created.append(retry.headers["X-Task-Id"])

        assert _events(retry)[-1]["type"] == "done"
        assert len(retry_agent.calls) == 1
        assert "## Graphs" in retry_agent.calls[0]["messages"][0]["content"]
        content = (folder / "note.md").read_text(encoding="utf-8")
        assert "new intro" in content and "topped up graphs" in content
        assert not draft.exists()

    def test_a_cancelled_chapter_batch_skips_queued_chapters_and_restores_returned_ones(self, api):
        _client, username, folder = api
        parts = folder / "note_parts"
        base = _outline()
        chapters = [
            *base.chapters,
            *[
                Chapter(id=cid, title=f"Chapter {cid}", summary=f"s{cid}", slide_keys=["aaaa0000_005"], max_chars=2000)
                for cid in range(3, 7)
            ],
        ]
        outline = base.model_copy(update={"chapters": chapters})
        (parts / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
        for chapter in chapters[2:]:
            md = f"## {chapter.title}\n\nold {chapter.id}"
            (parts / f"ch_{chapter.id:02d}.md").write_text(md, encoding="utf-8")
            meta = ChapterResult(
                chapter_id=chapter.id, status="done", chars=len(md), model="m", input_sha256="old"
            )
            (parts / f"ch_{chapter.id:02d}.meta.json").write_text(meta.model_dump_json(), encoding="utf-8")
        old_texts = {
            chapter.id: (parts / f"ch_{chapter.id:02d}.md").read_text(encoding="utf-8")
            for chapter in chapters
        }
        ctx = load_regeneration_context(str(folder), f"clerk_{username}", username)
        plan = RegeneratePlan.model_validate_json(
            _plan(ctx.catalog.model_dump(), {f"chapter:{cid}" for cid in range(1, 7)})
        )
        cancelled = threading.Event()
        all_started = threading.Event()
        cancelled_streams = threading.Event()
        release = threading.Event()
        started: list[int] = []
        cancelled_chapters: list[int] = []
        lock = threading.Lock()

        def blocking_write(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
            chapter = _chapter_for_payload(folder, payload)
            with lock:
                started.append(chapter.id)
                if len(started) >= 4:
                    all_started.set()
            assert cancel_event is not None
            while not release.is_set():
                if cancel_event.wait(0.05):
                    with lock:
                        cancelled_chapters.append(chapter.id)
                        if len(cancelled_chapters) >= 4:
                            cancelled_streams.set()
                    raise AgentBridgeError("Agent run was cancelled")
            return _done_chapter_writer(folder, usage_tokens=10)(payload, on_event, timeout=timeout, env=env, cancel_event=cancel_event)

        error: list[BaseException] = []

        def run():
            try:
                stepwise_mod.run_stepwise_regeneration(
                    ctx,
                    plan,
                    model=MODEL,
                    language="English",
                    provider="",
                    username=username,
                    clerk_user_id=f"clerk_{username}",
                    task_id="cancelled-many-task",
                    should_stop=cancelled.is_set,
                )
            except BaseException as exc:
                error.append(exc)

        with patch.object(recipe_runner, "run_agent_stream", side_effect=blocking_write):
            thread = threading.Thread(target=run)
            thread.start()
            assert all_started.wait(30)
            assert sorted(started) == [1, 2, 3, 4]
            cancelled.set()
            assert cancelled_streams.wait(5)
            release.set()
            thread.join(timeout=10)
            assert not thread.is_alive()

        assert len(error) == 1 and isinstance(error[0], GenerationCancelled)
        assert sorted(started) == [1, 2, 3, 4]
        assert sorted(cancelled_chapters) == [1, 2, 3, 4]
        for chapter in chapters:
            assert (parts / f"ch_{chapter.id:02d}.md").read_text(encoding="utf-8") == old_texts[chapter.id]

    def test_pending_outline_is_settled_before_paid_steps_and_survives_rollback(self, api, created):
        from app.kernel.artifacts import get_artifact_store, read_json_artifact
        from app.kernel.pending_outputs import Output, pending_outputs, register_outputs, settle_outputs

        client, _, folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"outline"})
        previous = Output("note.outline", "outline", _outline().model_dump(mode="json"), producer="recipe:notegen")
        store = get_artifact_store()
        with (
            patch.object(store, "put_json", side_effect=OSError("index unavailable")),
            patch.object(recipe_runner, "complete") as generate,
        ):
            assert register_outputs(str(folder), previous) == [None]
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])
        assert _events(response)[-1]["type"] == "error"
        generate.assert_not_called()
        assert pending_outputs(str(folder), previous.kind) == {previous.key: previous}

        def plan_again(*args, **kwargs):
            _, saved = read_json_artifact(str(folder), previous.kind, previous.key)
            assert saved == previous.content
            return _outline_reply(_outline().model_copy(update={"summary": "abandoned"})), Usage()

        def fail_chapter_one(payload, on_event=None, **kwargs):
            chapter = _chapter_for_payload(folder, payload)
            if chapter.id == 1:
                raise RuntimeError("writer failed")
            return _done_chapter_writer(folder)(payload, on_event, **kwargs)

        with (
            patch.object(recipe_runner, "complete", side_effect=plan_again),
            patch.object(recipe_runner, "run_agent_stream", side_effect=fail_chapter_one),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])
        assert _events(response)[-1]["step_id"] == "chapter:1"
        settle_outputs(str(folder))
        _, restored = read_json_artifact(str(folder), previous.kind, previous.key)
        assert restored == previous.content

    def test_a_selected_repair_runs_after_merge(self, api, created):
        client, username, folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"repair"})
        repaired: dict = {"chapter_calls": 0}

        def check(payload, timeout_for=None, **kwargs):
            if "markdown" in payload:
                repaired["received"] = payload["markdown"]
            return _repair_check(payload, timeout_for, **kwargs)

        def repair_stream(payload, on_event=None, *, timeout=0, env=None, cancel_event=None):
            if "document" not in payload["tool_context"]:
                repaired["chapter_calls"] += 1
            else:
                repaired["clerk_user_id"] = (env or {}).get("GATEWAY_API_KEY")
            return _repair_stream()(payload, on_event, timeout=timeout, env=env, cancel_event=cancel_event)

        with (
            patch.object(render_check, "_run_check", side_effect=check),
            patch.object(recipe_runner, "run_agent_stream", side_effect=repair_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "done", events[-5:]
        assert events[-1]["updated"] is True
        assert repaired["chapter_calls"] == 0
        assert "old intro" in repaired["received"] and "old graphs" in repaired["received"]
        assert repaired["clerk_user_id"] == f"clerk_{username}"
        assert (folder / "note.md").read_text(encoding="utf-8").endswith("<!-- repaired -->")

    def test_a_failing_repair_names_the_step_and_keeps_the_note(self, api, created):
        client, username, folder = api
        plan = _plan(client.get(CATALOG_URL).json(), {"repair"})

        def failing_repair(*args, **kwargs):
            raise TimeoutError("Note repair exceeded the run deadline")

        with (
            patch.object(render_check, "_run_check", side_effect=failing_repair),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "repair"
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"


def _slides_dispatch(
    folder,
    created,
    *,
    total_tokens=42,
    seen=None,
    all_pages=None,
    pages=("page_001.png", "page_002.png"),
    fail=None,
):
    def fake_dispatch(**kwargs):
        created.append(kwargs["task_id"])
        task = task_manager.get_task(kwargs["task_id"])
        if seen is not None:
            seen.update(kwargs)
            seen["task"] = task
            seen["task_inputs"] = (task.result or {}).get("inputs") if task else None
            seen["task_workflow"] = (task.result or {}).get("workflow") if task else None
        if fail:
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=10)
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.FAILED, error_message=fail)
            return
        staging = folder / ".stepwise" / kwargs["task_id"]
        image_dir = staging / "slides_img"
        image_dir.mkdir(parents=True, exist_ok=True)
        if seen is not None:
            seen["staged_images"] = sorted(path.name for path in image_dir.iterdir())
        for page in pages:
            (image_dir / page).write_bytes(b"new png")
        content = all_pages if all_pages is not None else {"page_001": {"detailed_markdown": "new slide"}}
        (image_dir / "all_pages.json").write_text(json.dumps(content), encoding="utf-8")
        (staging / "slides.pdf").write_bytes(b"staged input")
        task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=50)
        task_manager.update_task_status(
            kwargs["task_id"], TaskStatus.COMPLETED, progress=100, result={"total_tokens": total_tokens}
        )
        if seen is not None:
            seen["task"] = task_manager.get_task(kwargs["task_id"])

    return fake_dispatch


def _recording_dispatch(
    folder,
    created,
    *,
    kind,
    total_tokens=0,
    seen=None,
    fail=None,
    frame_files=("frame_001.jpg",),
    all_pages=None,
):
    def fake_dispatch(**kwargs):
        created.append(kwargs["task_id"])
        task = task_manager.get_task(kwargs["task_id"])
        if seen is not None:
            seen.update(kwargs)
            seen["task"] = task
            seen["task_inputs"] = (task.result or {}).get("inputs") if task else None
            seen["task_workflow"] = (task.result or {}).get("workflow") if task else None
        if fail:
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=10)
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.FAILED, error_message=fail)
            return
        staging = folder / ".stepwise" / kwargs["task_id"]
        staging.mkdir(parents=True, exist_ok=True)
        if kind == "transcript":
            (staging / "transcription.vtt").write_text(
                "WEBVTT\n\n00:00.000 --> 00:01.000\nnew words\n", encoding="utf-8"
            )
            (staging / "recording.mp3").write_bytes(b"audio")
            frames = staging / "frames"
            frames.mkdir()
            (frames / "frame_001.jpg").write_bytes(b"ignored frame")
            (frames / "all_pages.json").write_text('{"ignored": true}', encoding="utf-8")
        else:
            frames = staging / "frames"
            frames.mkdir(parents=True, exist_ok=True)
            for frame_name in frame_files:
                (frames / frame_name).write_bytes(b"new jpg")
            payload = all_pages if all_pages is not None else {"frame_001": {"detailed_markdown": "new frame"}}
            (frames / "all_pages.json").write_text(json.dumps(payload), encoding="utf-8")
            (staging / "transcription.vtt").write_text("ignored transcript", encoding="utf-8")
        task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=50)
        task_manager.update_task_status(
            kwargs["task_id"], TaskStatus.COMPLETED, progress=100, result={"total_tokens": total_tokens}
        )

    return fake_dispatch


class TestSourceRegeneration:
    def test_regenerating_slides_dispatches_the_parse_task_and_commits_slides_img(self, api, created):
        client, username, folder = api
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {"slides": {"similarity_threshold": 10}},
                "inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]},
            },
        )
        catalog = client.get(CATALOG_URL).json()
        slides_step = next(step for step in catalog["steps"] if step["id"] == "slides")
        assert slides_step["can_regenerate"] is True and slides_step["model"] == SLIDES_MODEL
        plan = _plan(catalog, {"slides"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(folder, created, seen=seen),
            ) as dispatch,
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan, model="")
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        done = events[-1]
        assert done["type"] == "done" and done["updated"] is False
        assert any(
            e["type"] == "step_done" and e["step_id"] == "slides" and e["status"] == "done" and e["tokens"] == 42
            for e in events
        )
        dispatch.assert_called_once()
        assert seen["file_keys"] == [f"users/{username}/tasks/test-task/slides.pdf"]
        assert seen["original_filenames"] == ["slides.pdf"]
        assert seen["model"] == SLIDES_MODEL and seen["provider"] == ""
        assert seen["spec"].similarity_threshold == 10
        assert seen["task_folder"] == f"test-task/.stepwise/{seen['task_id']}"
        assert seen["task_inputs"]["keys"] == [f"users/{username}/tasks/test-task/slides.pdf"]
        assert seen["task"].short_id == "test-task" and seen["task"].model == SLIDES_MODEL
        assert seen["task"].status == TaskStatus.COMPLETED
        save.assert_not_called()
        task = task_manager.get_task(response.headers["X-Task-Id"])
        assert task.status == TaskStatus.COMPLETED
        assert "note_selection" not in task.result
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        committed = json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
        assert committed == {"page_001": {"detailed_markdown": "new slide"}}
        assert (folder / "slides_img" / "page_001.png").read_bytes() == b"new png"
        assert not any((folder / ".stepwise").rglob("*")) if (folder / ".stepwise").exists() else True

    def test_slides_regeneration_points_manifest_at_the_new_pdf_and_removes_the_old_hash_copy(
        self, api, created
    ):
        client, username, folder = api
        (folder / "new.pdf").write_bytes(b"%PDF-1.4 new")
        (folder / "aaaaaaaa.pdf").write_bytes(b"old hash copy")
        (folder / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    "aaaaaaaa": {
                        "original_name": "old.pdf",
                        "hash_name": "aaaaaaaa.pdf",
                        "pages": 0,
                    }
                }
            ),
            encoding="utf-8",
        )
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="new.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={"inputs": {"keys": [f"users/{username}/tasks/test-task/new.pdf"]}},
        )
        plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
        new_hash = hashlib.sha256(b"new.pdf").hexdigest()[:8]
        entries = source_materials_state.read_state(str(folder)) or []
        source_materials_state.write_state(str(folder), entries, pdf_hash_aliases={"aaaaaaaa": new_hash})

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(folder, created),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert _events(response)[-1]["type"] == "done"
        manifest = json.loads((folder / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest == {
            new_hash: {
                "original_name": "new.pdf",
                "hash_name": "new.pdf",
                "pages": 0,
                "aliases": ["aaaaaaaa"],
            }
        }
        assert not (folder / "aaaaaaaa.pdf").exists()
        assert (folder / "new.pdf").read_bytes() == b"%PDF-1.4 new"

    def test_manifest_sync_keeps_replaced_pdf_hashes_as_aliases_and_measures_new_pages(self, tmp_path):
        (tmp_path / "new.pdf").write_bytes(make_pdf(["page 1", "page 2"]))
        (tmp_path / "keep.pdf").write_bytes(make_pdf(["page 1", "page 2", "page 3"]))
        old_hash = hashlib.sha256(b"old.pdf").hexdigest()[:8]
        keep_hash = hashlib.sha256(b"keep.pdf").hexdigest()[:8]
        new_hash = hashlib.sha256(b"new.pdf").hexdigest()[:8]
        (tmp_path / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    old_hash: {"original_name": "old.pdf", "hash_name": "old.pdf", "pages": 5},
                    keep_hash: {"original_name": "keep.pdf", "hash_name": "keep.pdf", "pages": 3},
                }
            ),
            encoding="utf-8",
        )

        source_materials_state.write_state(
            str(tmp_path),
            [],
            pdf_hash_aliases={old_hash: new_hash},
        )
        source_materials_state.sync_pdf_manifest(
            str(tmp_path), [("new.pdf", "new.pdf"), ("keep.pdf", "keep.pdf")]
        )

        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest[new_hash] == {
            "original_name": "new.pdf",
            "hash_name": "new.pdf",
            "pages": 2,
            "aliases": [old_hash],
        }
        assert manifest[keep_hash] == {"original_name": "keep.pdf", "hash_name": "keep.pdf", "pages": 3}
        assert source_materials_state.pdf_hash_aliases(str(tmp_path)) == {old_hash: new_hash}

    def test_manifest_sync_pairs_deleted_and_replaced_pdfs_only_by_recorded_alias(self, tmp_path):
        old_hash = source_materials_state.pdf_hash_for_name("deleted.pdf")
        replaced_hash = source_materials_state.pdf_hash_for_name("replaced.pdf")
        new_hash = source_materials_state.pdf_hash_for_name("replacement.pdf")
        (tmp_path / "replacement.pdf").write_bytes(b"%PDF-1.4 replacement")
        (tmp_path / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    old_hash: {"original_name": "deleted.pdf", "hash_name": "deleted.pdf", "pages": 2},
                    replaced_hash: {"original_name": "replaced.pdf", "hash_name": "replaced.pdf", "pages": 3},
                }
            ),
            encoding="utf-8",
        )
        source_materials_state.write_state(
            str(tmp_path),
            [],
            pdf_hash_aliases={replaced_hash: new_hash},
        )

        source_materials_state.sync_pdf_manifest(str(tmp_path), [("replacement.pdf", "replacement.pdf")])

        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest == {
            new_hash: {
                "original_name": "replacement.pdf",
                "hash_name": "replacement.pdf",
                "pages": 0,
                "aliases": [replaced_hash],
            }
        }
        assert old_hash not in manifest[new_hash]["aliases"]
        assert source_materials_state.pdf_hash_aliases(str(tmp_path)) == {replaced_hash: new_hash}

    def test_manifest_sync_follows_an_alias_chain_across_renames(self, tmp_path):
        first_hash = source_materials_state.pdf_hash_for_name("first.pdf")
        second_hash = source_materials_state.pdf_hash_for_name("second.pdf")
        third_hash = source_materials_state.pdf_hash_for_name("third.pdf")
        (tmp_path / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    first_hash: {"original_name": "first.pdf", "hash_name": "first.pdf", "pages": 2},
                }
            ),
            encoding="utf-8",
        )
        (tmp_path / "second.pdf").write_bytes(b"%PDF-1.4 second")
        source_materials_state.write_state(str(tmp_path), [], pdf_hash_aliases={first_hash: second_hash})
        source_materials_state.sync_pdf_manifest(str(tmp_path), [("second.pdf", "second.pdf")])
        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest[second_hash]["aliases"] == [first_hash]

        (tmp_path / "third.pdf").write_bytes(b"%PDF-1.4 third")
        source_materials_state.write_state(
            str(tmp_path),
            [],
            pdf_hash_aliases={first_hash: second_hash, second_hash: third_hash},
        )
        source_materials_state.sync_pdf_manifest(str(tmp_path), [("third.pdf", "third.pdf")])

        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest[third_hash]["aliases"] == [first_hash, second_hash]

    def test_manifest_sync_drops_an_alias_equal_to_an_active_hash_when_replaced_back(self, tmp_path):
        first_hash = source_materials_state.pdf_hash_for_name("first.pdf")
        second_hash = source_materials_state.pdf_hash_for_name("second.pdf")
        (tmp_path / "first.pdf").write_bytes(b"%PDF-1.4 first")
        (tmp_path / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    second_hash: {
                        "original_name": "second.pdf",
                        "hash_name": "second.pdf",
                        "pages": 2,
                        "aliases": [first_hash],
                    }
                }
            ),
            encoding="utf-8",
        )
        source_materials_state.write_state(
            str(tmp_path),
            [],
            pdf_hash_aliases={first_hash: second_hash, second_hash: first_hash},
        )

        source_materials_state.sync_pdf_manifest(str(tmp_path), [("first.pdf", "first.pdf")])

        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest[first_hash]["aliases"] == [second_hash]
        assert first_hash not in manifest[first_hash]["aliases"]

    def test_manifest_sync_drops_aliases_that_collide_with_another_active_hash(self, tmp_path):
        old_hash = source_materials_state.pdf_hash_for_name("old.pdf")
        active_hash = source_materials_state.pdf_hash_for_name("active.pdf")
        target_hash = source_materials_state.pdf_hash_for_name("target.pdf")
        (tmp_path / "active.pdf").write_bytes(b"%PDF-1.4 active")
        (tmp_path / "target.pdf").write_bytes(b"%PDF-1.4 target")
        (tmp_path / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    old_hash: {
                        "original_name": "old.pdf",
                        "hash_name": "old.pdf",
                        "pages": 1,
                        "aliases": [active_hash],
                    }
                }
            ),
            encoding="utf-8",
        )
        source_materials_state.write_state(
            str(tmp_path),
            [],
            pdf_hash_aliases={old_hash: target_hash},
        )

        source_materials_state.sync_pdf_manifest(
            str(tmp_path),
            [("active.pdf", "active.pdf"), ("target.pdf", "target.pdf")],
        )

        manifest = json.loads((tmp_path / "pdf_manifest.json").read_text(encoding="utf-8"))
        assert manifest[active_hash] == {
            "original_name": "active.pdf",
            "hash_name": "active.pdf",
            "pages": 0,
        }
        assert manifest[target_hash]["aliases"] == [old_hash]
        assert active_hash not in manifest[target_hash]["aliases"]

    @pytest.mark.usefixtures("source_endpoints")
    def test_later_stepwise_slides_task_does_not_replace_uploaded_slide_sources(self, api, created):
        client, username, folder = api
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
        original = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(original.id)
        task_manager.update_task_status(
            original.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "saved-slides-provider",
                    "slides": {"similarity_threshold": 10},
                },
                "inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]},
            },
        )
        stepwise = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="later.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(stepwise.id)
        task_manager.update_task_status(
            stepwise.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "stepwise-provider",
                    "slides": {"similarity_threshold": 99},
                    "stepwise_source": "slides",
                    "task_folder": f"test-task/.stepwise/{stepwise.id}",
                },
                "inputs": {"keys": [f"users/{username}/tasks/test-task/later.pdf"]},
            },
        )
        catalog = client.get(CATALOG_URL).json()
        slides = next(step for step in catalog["steps"] if step["id"] == "slides")
        assert slides["provider"] == "saved-slides-provider"
        plan = _plan(catalog, {"slides"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(folder, created, seen=seen),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert _events(response)[-1]["type"] == "done"
        assert seen["file_keys"] == [f"users/{username}/tasks/test-task/slides.pdf"]
        assert seen["original_filenames"] == ["slides.pdf"]
        assert seen["provider"] == "saved-slides-provider"
        assert seen["spec"].similarity_threshold == 10
        assert seen["task_workflow"]["stepwise_source"] == "slides"

    @pytest.mark.usefixtures("source_endpoints")
    def test_screenshot_step_dispatches_the_recording_task_and_commits_frames(self, api, created):
        client, username, folder = api
        (folder / "recording.mp4").write_bytes(b"video")
        (folder / "transcription.vtt").write_text("old transcript", encoding="utf-8")
        (folder / "frames").mkdir(exist_ok=True)
        (folder / "frames" / "all_pages.json").write_text('{"old": true}', encoding="utf-8")
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=SLIDES_MODEL,
            original_filename="recording.mp4",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "saved-recording-provider",
                    "recording": {"sources": ["transcript", "screenshot"], "frame_interval_seconds": 10},
                },
                "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
            },
        )
        catalog = client.get(CATALOG_URL).json()
        screenshots = next(step for step in catalog["steps"] if step["id"] == "screenshots")
        assert screenshots["can_regenerate"] is True and screenshots["model"] == SLIDES_MODEL
        assert screenshots["provider"] == "saved-recording-provider"
        plan = _plan(catalog, {"screenshots"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(folder, created, kind="screenshot", total_tokens=4, seen=seen),
            ),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "done" and events[-1]["updated"] is False
        assert any(
            e["type"] == "step_done" and e["step_id"] == "screenshots" and e["status"] == "done" and e["tokens"] == 4
            for e in events
        )
        assert seen["file_key"] == f"users/{username}/tasks/test-task/recording.mp4"
        assert seen["model"] == SLIDES_MODEL and seen["provider"] == "saved-recording-provider"
        assert seen["spec"].sources == ("screenshot",) and seen["spec"].frame_interval_seconds == 10
        assert seen["task_workflow"]["recording"]["sources"] == ["screenshot"]
        assert RecordingSpec.from_task_result(seen["task"].result).sources == ("screenshot",)
        save.assert_not_called()
        committed = json.loads((folder / "frames" / "all_pages.json").read_text(encoding="utf-8"))
        assert committed == {"frame_001": {"detailed_markdown": "new frame"}}
        assert (folder / "transcription.vtt").read_text(encoding="utf-8") == "old transcript"
        refreshed = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert refreshed["transcript"]["can_regenerate"] is True
        assert refreshed["screenshots"]["can_regenerate"] is True

    def test_transcript_step_dispatches_a_transcript_only_recording_task(self, api, created):
        client, username, folder = api
        (folder / "recording.mp4").write_bytes(b"video")
        (folder / "transcription.vtt").write_text("old transcript", encoding="utf-8")
        (folder / "transcription.txt").write_text("old txt", encoding="utf-8")
        (folder / "frames").mkdir(exist_ok=True)
        (folder / "frames" / "all_pages.json").write_text('{"old frames": true}', encoding="utf-8")
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=SLIDES_MODEL,
            original_filename="recording.mp4",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "saved-recording-provider",
                    "recording": {
                        "sources": ["transcript", "screenshot"],
                        "frame_interval_seconds": 10,
                        "similarity_threshold": 8,
                    },
                },
                "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
            },
        )
        plan = _plan(client.get(CATALOG_URL).json(), {"transcript"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(folder, created, kind="transcript", seen=seen),
            ) as dispatch,
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "done" and events[-1]["updated"] is False
        assert any(
            e["type"] == "step_done" and e["step_id"] == "transcript" and e["status"] == "done" and e["tokens"] == 0
            for e in events
        )
        dispatch.assert_called_once()
        assert seen["file_key"] == f"users/{username}/tasks/test-task/recording.mp4"
        assert seen["subtitle_key"] is None
        assert seen["model"] == SLIDES_MODEL and seen["provider"] == "saved-recording-provider"
        assert seen["spec"].sources == ("transcript",)
        assert seen["spec"].frame_interval_seconds == 10
        assert seen["task_workflow"]["recording"]["sources"] == ["transcript"]
        assert RecordingSpec.from_task_result(seen["task"].result).sources == ("transcript",)
        assert seen["task_inputs"]["file_key"] == f"users/{username}/tasks/test-task/recording.mp4"
        save.assert_not_called()
        assert (folder / "transcription.vtt").read_text(encoding="utf-8").endswith("new words\n")
        assert not (folder / "transcription.txt").exists()
        assert json.loads((folder / "frames" / "all_pages.json").read_text(encoding="utf-8")) == {
            "old frames": True
        }
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        refreshed = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert refreshed["transcript"]["can_regenerate"] is True
        assert refreshed["screenshots"]["can_regenerate"] is True

    def test_regenerated_transcript_uses_the_transcription_saved_on_the_task(self, api, created, monkeypatch):
        client, username, folder = api
        (folder / "recording.mp4").write_bytes(b"video")
        (folder / "transcription.vtt").write_text("old transcript", encoding="utf-8")
        (folder / "transcription.txt").write_text("old txt", encoding="utf-8")
        (folder / "frames").mkdir(exist_ok=True)
        (folder / "frames" / "all_pages.json").write_text('{"old frames": true}', encoding="utf-8")
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=SLIDES_MODEL,
            original_filename="recording.mp4",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "saved-recording-provider",
                    "recording": {"sources": ["transcript", "screenshot"], "frame_interval_seconds": 10},
                },
                "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
            },
        )
        selection = TranscriptionSelection(
            endpoint_id="saved-stt", model="whisper-large-v3", language="en", chunk_seconds=30, parallel=2
        )
        monkeypatch.setattr(note_routes, "require_transcription", lambda clerk_user_id: selection)
        plan = _plan(client.get(CATALOG_URL).json(), {"transcript"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(folder, created, kind="transcript", seen=seen),
            ) as dispatch,
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert events[-1]["type"] == "done" and events[-1]["updated"] is False
        dispatch.assert_called_once()
        assert seen["spec"].sources == ("transcript",)
        assert seen["spec"].transcription == selection
        assert seen["task_workflow"]["recording"]["transcription"] == selection.to_dict()
        regenerate = task_manager.get_task(response.headers["X-Task-Id"]).result["regenerate"]
        assert regenerate["transcription"] == selection.to_dict()
        save.assert_not_called()
        assert (folder / "transcription.vtt").read_text(encoding="utf-8").endswith("new words\n")
        assert not (folder / "transcription.txt").exists()

    def test_a_committed_transcript_clears_saved_chunk_results(self, api):
        _client, _username, folder = api
        staging = folder / ".stepwise" / "source-task"
        staging.mkdir(parents=True)
        (staging / "transcription.vtt").write_text("WEBVTT\n\nnew words\n", encoding="utf-8")
        chunk = folder / ".artifacts" / "transcript_chunks" / "chunk_00000.json"
        chunk.parent.mkdir(parents=True)
        chunk.write_text("{}", encoding="utf-8")

        stepwise_mod._commit_transcript(str(folder), str(staging), lambda: False, "group")

        assert (folder / "transcription.vtt").read_text(encoding="utf-8") == "WEBVTT\n\nnew words\n"
        assert not chunk.exists()
        assert not chunk.parent.exists()

    def test_a_cancelled_transcript_commit_keeps_saved_chunk_results(self, api):
        _client, _username, folder = api
        staging = folder / ".stepwise" / "source-task"
        staging.mkdir(parents=True)
        (staging / "transcription.vtt").write_text("WEBVTT\n\nnew words\n", encoding="utf-8")
        chunk = folder / ".artifacts" / "transcript_chunks" / "chunk_00000.json"
        chunk.parent.mkdir(parents=True)
        chunk.write_text("{}", encoding="utf-8")
        cancelled = threading.Event()
        cancelled.set()

        with pytest.raises(GenerationCancelled):
            stepwise_mod._commit_transcript(str(folder), str(staging), cancelled.is_set, "group")

        assert chunk.exists()

    @pytest.mark.usefixtures("source_endpoints")
    def test_regenerating_screenshots_keeps_the_recorded_subtitle_for_the_transcript_step(self, api, created):
        client, username, folder = api
        (folder / "recording.mp4").write_bytes(b"video")
        (folder / "transcription.vtt").write_text("old transcript", encoding="utf-8")
        (folder / "frames").mkdir(exist_ok=True)
        (folder / "frames" / "all_pages.json").write_text('{"old": true}', encoding="utf-8")
        subtitle_key = f"users/{username}/tasks/test-task/sample-lecture.vtt"
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=SLIDES_MODEL,
            original_filename="recording.mp4",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={
                "workflow": {
                    "provider": "saved-recording-provider",
                    "recording": {"sources": ["transcript", "screenshot"], "frame_interval_seconds": 10},
                },
                "inputs": {
                    "file_key": f"users/{username}/tasks/test-task/recording.mp4",
                    "subtitle_key": subtitle_key,
                },
            },
        )
        screenshots_plan = _plan(client.get(CATALOG_URL).json(), {"screenshots"})
        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(folder, created, kind="screenshot"),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, screenshots_plan)
        created.append(response.headers["X-Task-Id"])
        assert response.status_code == 200 and _events(response)[-1]["type"] == "done"

        refreshed = client.get(CATALOG_URL).json()
        transcript_plan = _plan(refreshed, {"transcript"})
        seen: dict = {}
        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(folder, created, kind="transcript", seen=seen),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, transcript_plan)
        created.append(response.headers["X-Task-Id"])
        assert response.status_code == 200 and _events(response)[-1]["type"] == "done"
        assert seen["subtitle_key"] == subtitle_key
        assert seen["spec"].sources == ("transcript",)

    def test_manifest_hash_pdf_maps_back_to_the_original_filename(self, api, created):
        client, username, folder = api
        (folder / "abc12345.pdf").write_bytes(b"%PDF-1.4 placeholder")
        (folder / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    "abc12345": {
                        "original_name": "lecture.pdf",
                        "hash_name": "abc12345.pdf",
                        "pages": 2,
                    }
                }
            ),
            encoding="utf-8",
        )
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="lecture.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={"inputs": {"keys": [f"users/{username}/tasks/test-task/abc12345.pdf"]}},
        )
        catalog = client.get(CATALOG_URL).json()
        slides_step = next(step for step in catalog["steps"] if step["id"] == "slides")
        assert slides_step["can_regenerate"] is True
        plan = _plan(catalog, {"slides"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(folder, created, total_tokens=7, seen=seen),
            ),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert _events(response)[-1]["type"] == "done"
        assert seen["file_keys"] == [f"users/{username}/tasks/test-task/abc12345.pdf"]
        assert seen["original_filenames"] == ["lecture.pdf"]
        save.assert_not_called()

    def test_image_only_slide_regeneration_stages_images_for_the_dispatched_task(self, api, created):
        client, username, folder = api
        (folder / "slides_img" / "page_001.png").write_bytes(b"png")
        (folder / "pdf_manifest.json").write_text(
            json.dumps(
                {
                    "abc12345": {
                        "original_name": "lecture.pdf",
                        "hash_name": "abc12345.pdf",
                        "pages": 1,
                    }
                }
            ),
            encoding="utf-8",
        )
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="lecture.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
        catalog = client.get(CATALOG_URL).json()
        plan = _plan(catalog, {"slides"})
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(
                    folder,
                    created,
                    total_tokens=5,
                    seen=seen,
                    pages=("page_001.png",),
                    all_pages={"page_001": {"detailed_markdown": "new image page"}},
                ),
            ),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        assert _events(response)[-1]["type"] == "done"
        assert seen["file_keys"] == []
        assert seen["task_inputs"]["images_only"] is True
        assert seen["staged_images"] == ["page_001.png"]
        assert seen["original_filenames"] == ["lecture.pdf"]
        save.assert_not_called()
        assert json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8")) == {
            "page_001": {"detailed_markdown": "new image page"}
        }
        refreshed = {step["id"]: step for step in client.get(CATALOG_URL).json()["steps"]}
        assert refreshed["slides"]["can_regenerate"] is True

    def test_a_failed_source_step_keeps_the_note_and_names_the_step(self, api, created):
        client, username, folder = api
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={"inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]}},
        )
        plan = _plan(client.get(CATALOG_URL).json(), {"slides"})

        with (
            patch.object(
                stepwise_mod,
                "dispatch_slides_task",
                side_effect=_slides_dispatch(folder, created, fail="corrupt PDF"),
            ),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "slides"
        assert "corrupt PDF" in events[-1]["message"]
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        restored = json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
        assert restored == {k: {"detailed_markdown": v} for k, v in TEXTS.items()}

    def test_a_cancelled_source_step_never_commits_its_staged_output(self, api, created):
        _client, username, folder = api
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={"inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]}},
        )
        ctx = load_regeneration_context(str(folder), f"clerk_{username}", username)
        plan = RegeneratePlan.model_validate_json(_plan(ctx.catalog.model_dump(), {"slides"}))
        cancelled = threading.Event()
        base_dispatch = _slides_dispatch(folder, created, total_tokens=9)

        def dispatch_then_complete(**kwargs):
            base_dispatch(**kwargs)
            cancelled.set()

        with (
            patch.object(stepwise_mod, "dispatch_slides_task", side_effect=dispatch_then_complete),
            patch.object(stepwise_mod, "stop_dispatched_task") as stop,
        ):
            with pytest.raises(GenerationCancelled):
                stepwise_mod.run_stepwise_regeneration(
                    ctx,
                    plan,
                    model=MODEL,
                    language="English",
                    provider="",
                    username=username,
                    clerk_user_id=f"clerk_{username}",
                    task_id="cancelled-source-task",
                    should_stop=cancelled.is_set,
                )

        stop.assert_not_called()
        restored = json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
        assert restored == {k: {"detailed_markdown": v} for k, v in TEXTS.items()}
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"


class TestRunBudget:
    def test_run_budget_cancels_a_source_step_and_names_it(self, api, created):
        client, username, folder = api
        (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.COMPLETED,
            result={"inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]}},
        )
        plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
        source_ids: list[str] = []

        def pending_dispatch(**kwargs):
            created.append(kwargs["task_id"])
            source_ids.append(kwargs["task_id"])
            task_manager.update_task_status(kwargs["task_id"], TaskStatus.PROCESSING, progress=10)

        with (
            patch.object(stepwise_mod, "_RUN_TIMEOUT_SECONDS", 0.2, create=True),
            patch.object(stepwise_mod, "_SOURCE_TIMEOUT_SECONDS", 0.4),
            patch.object(stepwise_mod, "_SOURCE_POLL_SECONDS", 0.02),
            patch.object(stepwise_mod, "dispatch_slides_task", side_effect=pending_dispatch),
            patch.object(stepwise_mod, "stop_dispatched_task") as stop,
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "slides"
        assert "run budget" in events[-1]["message"].lower()
        assert len(source_ids) == 1
        assert task_manager.get_task(source_ids[0]).status == TaskStatus.CANCELLED
        stop.assert_called_once()
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        restored = json.loads((folder / "slides_img" / "all_pages.json").read_text(encoding="utf-8"))
        assert restored == {k: {"detailed_markdown": v} for k, v in TEXTS.items()}

    def test_run_budget_stops_in_flight_chapters_at_the_deadline(self, api, created, monkeypatch):
        client, _username, folder = api
        parts = folder / "note_parts"
        old_outline = (parts / "outline.json").read_text(encoding="utf-8")
        old_ch1 = (parts / "ch_01.md").read_text(encoding="utf-8")
        plan = _plan(client.get(CATALOG_URL).json(), {"chapter:1"})
        seen_timeouts: list[float] = []

        class Clock:
            now = 1000.0

            def monotonic(self) -> float:
                return self.now

            def time(self) -> float:
                return time.time()

            def sleep(self, seconds: float) -> None:
                time.sleep(seconds)

        clock = Clock()
        monkeypatch.setattr(stepwise_mod, "time", clock)
        monkeypatch.setattr(recipe_runner, "time", clock)

        def stalled_agent(payload, on_event, *, timeout, env=None, cancel_event=None):
            seen_timeouts.append(timeout)
            clock.now += timeout
            raise AgentBridgeError(f"Agent CLI could not finish: timed out after {timeout} seconds")

        started = time.monotonic()
        with (
            patch.object(stepwise_mod, "_RUN_TIMEOUT_SECONDS", 1.0, create=True),
            patch.object(recipe_runner, "run_agent_stream", side_effect=stalled_agent),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        elapsed = time.monotonic() - started
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"].startswith("chapter:")
        assert "run budget" in events[-1]["message"].lower()
        assert elapsed < 4.0
        assert seen_timeouts and 0 < seen_timeouts[0] <= 1.0
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"
        assert (parts / "outline.json").read_text(encoding="utf-8") == old_outline
        assert (parts / "ch_01.md").read_text(encoding="utf-8") == old_ch1


class TestSingleModeNote:
    @pytest.fixture
    def single_folder(self, test_data_dir):
        folder = test_data_dir / "task" / "test-task"
        (folder / "slides_img").mkdir(parents=True)
        (folder / "slides_img" / "all_pages.json").write_text(
            json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
        )
        (folder / "note.md").write_text("# Previous note\n\nold content", encoding="utf-8")
        return folder

    @pytest.fixture
    def single_api(self, authenticated_client_with_user, single_folder):
        client, username = authenticated_client_with_user

        def resolve(user: str, task_folder: str) -> str:
            if user == username and task_folder == "test-task":
                return str(single_folder)
            raise HTTPException(status_code=404, detail="Task folder not found")

        with patch.object(note_routes, "resolve_task_folder_or_raise", side_effect=resolve):
            yield client, username, single_folder

    def test_catalog_lists_the_single_note_step(self, single_api):
        client, _username, _folder = single_api

        body = client.get(CATALOG_URL).json()

        assert body["mode"] == "single"
        assert [step["id"] for step in body["steps"]] == ["slides", "note"]
        note_step = body["steps"][1]
        assert note_step["reads"] == ["slides"] and note_step["depends_on"] == ["slides"]
        assert note_step["can_keep"] is True and note_step["can_regenerate"] is True

    def test_regenerates_the_note_and_reports_its_streamed_usage(self, single_api, created):
        client, username, folder = single_api
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        seen: dict = {}

        def fake_stream(**kwargs):
            seen.update(kwargs)
            yield "# Generated\n\n"
            yield "body \\(x\\)"
            yield '[USAGE]: {"total_tokens": 88}'
            yield "[DONE]"

        with (
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        events = _events(response)
        assert any(e["type"] == "content" and e["content"] for e in events)
        done = events[-1]
        assert done["type"] == "done" and done["updated"] is True
        assert seen["task_id"] == response.headers["X-Task-Id"]
        assert [e["tokens"] for e in events if e["type"] == "step_done" and e["step_id"] == "note"] == [88]
        content = (folder / "note.md").read_text(encoding="utf-8")
        assert content.startswith("# Generated") and "$x$" in content

    def test_catalog_reads_language_recorded_by_initial_generation_workflow(self, single_api, created):
        client, username, _folder = single_api
        task = task_manager.create_task(
            task_type=TaskType.NOTE_GENERATION,
            model=MODEL,
            original_filename="initial",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id, TaskStatus.PENDING, result={"workflow": {"language": "English"}}
        )

        body = client.get(CATALOG_URL).json()

        assert body["language"] == "English"

    def test_a_regenerated_note_records_its_language_for_the_next_catalog(self, single_api, created):
        client, _username, folder = single_api
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        def fake_stream(**kwargs):
            yield "# Generated\n\nbody"
            yield '[USAGE]: {"total_tokens": 12}'
            yield "[DONE]"

        with (
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan, language="English")
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200
        task = task_manager.get_task(response.headers["X-Task-Id"])
        assert task.result["language"] == "English"
        assert client.get(CATALOG_URL).json()["language"] == "English"

    def test_a_failed_note_stream_keeps_the_previous_note(self, single_api, created):
        client, _username, folder = single_api
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        def failing_stream(**kwargs):
            yield "[ERROR]: provider unavailable"

        with (
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=failing_stream),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "note"
        assert "provider unavailable" in events[-1]["message"]
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"

    def test_run_budget_stops_a_stalled_note_stream_at_the_deadline(self, single_api, created):
        client, _username, folder = single_api
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})
        seen_deadlines: list[float | None] = []

        def stalled_stream(*args, deadline=None, **kwargs):
            seen_deadlines.append(deadline)
            remaining = 2.0 if deadline is None else max(0.0, deadline - time.monotonic())
            threading.Event().wait(min(remaining, 2.0))
            yield "[ERROR]: note stream timed out"

        started = time.monotonic()
        with (
            patch.object(stepwise_mod, "_RUN_TIMEOUT_SECONDS", 0.4, create=True),
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=stalled_stream),
            patch.object(streaming_mod.note_store, "save_note") as save,
        ):
            response = _post(client, plan)
        elapsed = time.monotonic() - started
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "note"
        assert "run budget" in events[-1]["message"].lower()
        assert elapsed < 1.5
        assert seen_deadlines and seen_deadlines[0] is not None
        save.assert_not_called()
        assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"


class TestSourceChangePrompt:
    @pytest.fixture
    def source_api(self, authenticated_client_with_user, monkeypatch, created):
        client, username = authenticated_client_with_user
        folder = Path(resolve_user_task_folder(username, "test-task"))
        shutil.rmtree(folder, ignore_errors=True)
        (folder / "slides_img").mkdir(parents=True)
        (folder / "slides_img" / "all_pages.json").write_text(
            json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
        )
        (folder / "note.md").write_text("# Previous note\n\nold content", encoding="utf-8")
        (folder / "slides.pdf").write_bytes(b"old-pdf")
        monkeypatch.setattr(storage_utils, "use_object_storage", lambda: False)
        monkeypatch.setattr(source_materials, "use_object_storage", lambda: False)
        monkeypatch.setattr(source_materials, "paper_document_ids", lambda _username: set())
        task = task_manager.create_task(
            task_type=TaskType.SLIDES,
            model=SLIDES_MODEL,
            original_filename="slides.pdf",
            clerk_user_id=f"clerk_{username}",
            short_id="test-task",
        )
        created.append(task.id)
        task_manager.update_task_status(
            task.id,
            TaskStatus.PENDING,
            result={"inputs": {"keys": [build_s3_key(username, "test-task", "slides.pdf")]}},
        )
        task_manager.update_task_status(task.id, TaskStatus.COMPLETED)

        def resolve(user: str, task_folder: str) -> str:
            if user == username and task_folder == "test-task":
                return str(folder)
            raise HTTPException(status_code=404, detail="Task folder not found")

        with patch.object(note_routes, "resolve_task_folder_or_raise", side_effect=resolve):
            yield client, username, folder
        shutil.rmtree(folder, ignore_errors=True)

    def test_starting_stepwise_regeneration_clears_source_change(self, source_api, created):
        client, username, folder = source_api
        material = source_materials.enumerate_materials(username, "test-task")[0]
        staging_key = build_s3_key(
            username, "test-task", f".staging/materials/{material.id}/{'b' * 32}/new.pdf"
        )
        service = S3Service()
        service.s3_client.put_object(Bucket=service.bucket_name, Key=staging_key, Body=b"new-pdf")
        replaced = client.post(
            f"/api/notes/test-task/materials/{material.id}/replace",
            data={"uploaded_s3_key": staging_key, "uploaded_filename": "new.pdf"},
        )
        assert replaced.status_code == 200, replaced.text
        sidecar = folder / source_materials.SOURCE_CHANGE_FILE
        assert sidecar.exists()
        assert client.get("/api/notes/test-task/source-change").json()["changed"] is True

        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        def fake_stream(**kwargs):
            yield "# Generated\n\nnew body"
            yield "[DONE]"

        with (
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert not sidecar.exists()
        assert client.get("/api/notes/test-task/source-change").json()["changed"] is False

    def test_read_failure_still_clears_the_source_change(self, source_api, created):
        client, username, folder = source_api
        source_materials._record_source_change_locked(username, "test-task", "slides")
        sidecar = folder / source_materials.SOURCE_CHANGE_FILE
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        def fake_stream(**kwargs):
            yield "# Generated\n\nnew body"
            yield "[DONE]"

        def fail_first_read(*args, **kwargs):
            raise RuntimeError("storage down")

        with (
            patch.object(source_materials, "get_source_change", side_effect=fail_first_read) as read,
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert read.call_count == 1
        assert not sidecar.exists()
        assert client.get("/api/notes/test-task/source-change").json()["changed"] is False

    def test_clear_failure_retries_once_on_stream_done(self, source_api, created):
        client, username, folder = source_api
        source_materials._record_source_change_locked(username, "test-task", "slides")
        sidecar = folder / source_materials.SOURCE_CHANGE_FILE
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})

        def fake_stream(**kwargs):
            yield "# Generated\n\nnew body"
            yield "[DONE]"

        original_clear = source_materials.clear_source_change
        attempts = 0

        def flaky_clear(*args, **kwargs):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("storage down")
            return original_clear(*args, **kwargs)

        with (
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
            patch.object(source_materials, "clear_source_change", side_effect=flaky_clear) as clear,
            patch.object(note_routes.logger, "warning") as warn,
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert clear.call_count == 2
        assert warn.call_count == 1
        assert not sidecar.exists()
        assert client.get("/api/notes/test-task/source-change").json()["changed"] is False

    def test_clear_keeps_a_source_change_recorded_after_the_startup_read(self, source_api, created):
        client, username, folder = source_api
        sidecar = folder / source_materials.SOURCE_CHANGE_FILE
        source_materials._write_source_change(
            username,
            "test-task",
            ["slides"],
            "2020-01-01T00:00:00+00:00",
        )
        started = client.get("/api/notes/test-task/source-change").json()
        plan = _plan(client.get(CATALOG_URL).json(), {"note"})
        original_get = source_materials.get_source_change

        def get_then_record(user, task_folder):
            state = original_get(user, task_folder)
            source_materials._record_source_change_locked(username, "test-task", "media")
            return state

        def fake_stream(**kwargs):
            yield "# Generated\n\nnew body"
            yield "[DONE]"

        with (
            patch.object(source_materials, "get_source_change", side_effect=get_then_record) as read,
            patch.object(stepwise_mod, "generate_markdown_note_stream", side_effect=fake_stream),
            patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert read.call_count == 1
        assert sidecar.exists()
        after = client.get("/api/notes/test-task/source-change").json()
        assert after["changed"] is True
        assert after["changed_at"] != started["changed_at"]
        assert after["kinds"] == ["slides", "media"]


def _seed_slides_source_task(client, username: str, folder: Path):
    (folder / "slides.pdf").write_bytes(b"%PDF-1.4 placeholder")
    task = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=SLIDES_MODEL,
        original_filename="slides.pdf",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        result={
            "workflow": {"slides": {"similarity_threshold": 10}},
            "inputs": {"keys": [f"users/{username}/tasks/test-task/slides.pdf"]},
        },
    )
    return task


def _seed_screenshot_source_task(username: str, folder: Path):
    (folder / "recording.mp4").write_bytes(b"video")
    (folder / "transcription.vtt").write_text("old transcript", encoding="utf-8")
    frames = folder / "frames"
    frames.mkdir(exist_ok=True)
    (frames / "all_pages.json").write_text(json.dumps({"frame_001": {"detailed_markdown": "old frame"}}), encoding="utf-8")
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=SLIDES_MODEL,
        original_filename="recording.mp4",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.COMPLETED,
        result={
            "workflow": {
                "recording": {
                    "sources": ["transcript", "screenshot"],
                    "frame_interval_seconds": 10,
                    "similarity_threshold": 8,
                },
            },
            "inputs": {"file_key": f"users/{username}/tasks/test-task/recording.mp4"},
        },
    )
    return task


class TestStepwiseCheckpointIntegration:
    def test_slides_regeneration_rejects_page_analysis_rewind_and_undo(
        self, api, created, monkeypatch
    ):
        from datetime import datetime, timedelta

        from app.document_parsing.sidenote_handler import record_slide_page_analysis
        from app.kernel.artifact_legacy import ensure_task_artifacts, record_slide_pages
        from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
        from app.kernel.checkpoints import CheckpointUnavailable, rewind_checkpoint, undo_group
        from app.notes import note_store
        from app.shared.path_helper import get_app_dir

        client, username, folder = api
        app_folder = Path(get_app_dir(f"users/{username}/tasks/test-task"))
        shutil.copytree(folder, app_folder, dirs_exist_ok=True)
        folder = app_folder

        def resolve_folder(user: str, task_folder: str) -> str:
            if user == username and task_folder == "test-task":
                return str(folder)
            raise HTTPException(status_code=404, detail="Task folder not found")

        monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", resolve_folder)
        old_bytes = b"old slide png"
        old_payload = {"oldhash_001": {"detailed_markdown": "old slide"}}
        old_manifest = {"oldhash": {"original_name": "old.pdf", "hash_name": "old.pdf", "pages": 1}}
        slides_dir = folder / "slides_img"
        (slides_dir / "page_001.png").write_bytes(old_bytes)
        (slides_dir / "page_002.png").write_bytes(b"old second slide")
        (slides_dir / "all_pages.json").write_text(json.dumps(old_payload), encoding="utf-8")
        (folder / "pdf_manifest.json").write_text(json.dumps(old_manifest), encoding="utf-8")
        record_slide_pages(str(folder), group_id="old-slide-pages")
        old_artifact = record_slide_page_analysis(str(folder), old_payload)
        workspace = workspace_for_task_folder(str(folder))
        store = get_artifact_store()
        old_checkpoint = next(
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.artifact_kind == "slides.page_analysis" and record.version_after == old_artifact.version
        )
        task = _seed_slides_source_task(client, username, folder)
        created.append(task.id)
        ensure_task_artifacts(str(folder))
        plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
        before_ops = {record.id for record in store.list_workspace_checkpoints(workspace)}
        new_payload = {
            "newhash_001": {"detailed_markdown": "new slide"},
            "newhash_002": {"detailed_markdown": "new slide 2"},
        }
        seen: dict = {}
        base_dispatch = _slides_dispatch(
            folder,
            created,
            seen=seen,
            all_pages=new_payload,
            pages=("page_001.png",),
        )

        def dispatch_with_staging_artifact(**kwargs):
            base_dispatch(**kwargs)
            staging_workspace = workspace_for_task_folder(str(folder / ".stepwise" / kwargs["task_id"]))
            store.put_text(
                staging_workspace,
                "slides.page_analysis",
                "all_pages",
                "{}",
                schema_version=1,
                writer_type="run",
                writer_id="worker",
            )

        with (
            patch.object(stepwise_mod, "dispatch_slides_task", side_effect=dispatch_with_staging_artifact),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        new_ops = [
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.id not in before_ops
        ]
        assert new_ops
        assert {record.group_id for record in new_ops} == {seen["task_id"]}, [
            (record.artifact_kind, record.artifact_key, record.group_id)
            for record in sorted(new_ops, key=lambda item: item.created_at)
        ]
        media_kinds = {
            record.artifact_kind
            for record in new_ops
            if record.artifact_kind in {"slides.pages", "slides.page_analysis"}
        }
        assert media_kinds >= {"slides.pages", "slides.page_analysis"}
        assert {record.artifact_kind for record in new_ops} == {
            "slides.pages",
            "slides.page_analysis",
        }
        assert store.head(workspace, "slides.pages", "page_001") is not None
        assert store.head(workspace, "slides.pages", "page_002") is None
        assert sorted(path.name for path in slides_dir.glob("page_*.png")) == ["page_001.png"]
        assert (slides_dir / "page_001.png").read_bytes() == b"new png"
        assert json.loads((slides_dir / "all_pages.json").read_text(encoding="utf-8")) == new_payload
        staging_workspace = workspace_for_task_folder(str(folder / ".stepwise" / seen["task_id"]))
        assert store.list_artifacts([staging_workspace]) == []

        new_analysis = next(record for record in new_ops if record.artifact_kind == "slides.page_analysis")
        listed = client.get("/api/checkpoints", params={"workspace": workspace})
        assert listed.status_code == 200, listed.text
        items = {item["id"]: item for item in listed.json()}
        assert items[old_checkpoint.id]["rewindable"] is False
        assert "幻灯片/帧已重新生成" in items[old_checkpoint.id]["rewind_reason"]
        assert items[new_analysis.id]["rewindable"] is False
        assert "幻灯片/帧已重新生成" in items[new_analysis.id]["rewind_reason"]

        head_before = store.head(workspace, "slides.page_analysis", "all_pages")
        assert head_before is not None
        files_before = {path.name: path.read_bytes() for path in slides_dir.glob("page_*.png")}
        all_pages_before = (slides_dir / "all_pages.json").read_text(encoding="utf-8")
        manifest_before = (folder / "pdf_manifest.json").read_text(encoding="utf-8")

        rewind = client.post(
            f"/api/checkpoints/{old_checkpoint.id}/rewind",
            headers={"x-test-user": username},
            json={"workspace": workspace},
        )
        assert rewind.status_code == 409, rewind.text
        assert "幻灯片/帧已重新生成" in rewind.json()["detail"]
        undo = client.post(
            f"/api/checkpoints/groups/{seen['task_id']}/undo",
            headers={"x-test-user": username},
            json={"workspace": workspace},
        )
        assert undo.status_code == 409, undo.text
        assert "幻灯片/帧已重新生成" in undo.json()["detail"]
        with pytest.raises(CheckpointUnavailable, match="幻灯片/帧已重新生成"):
            undo_group(seen["task_id"], workspace=workspace)

        head_after = store.head(workspace, "slides.page_analysis", "all_pages")
        assert head_after is not None and head_after.version == head_before.version
        assert store.head(workspace, "slides.pages", "page_002") is None
        assert {path.name: path.read_bytes() for path in slides_dir.glob("page_*.png")} == files_before
        assert (slides_dir / "all_pages.json").read_text(encoding="utf-8") == all_pages_before
        assert (folder / "pdf_manifest.json").read_text(encoding="utf-8") == manifest_before

        base = datetime(2026, 1, 1)
        note_store.save_note(
            username, "test-task", "# note v1", source="generate", file_name="note.md", now=base
        )
        note_store.save_note(
            username,
            "test-task",
            "# note v2",
            source="generate",
            file_name="note.md",
            now=base + timedelta(seconds=10),
        )
        history = store.history(workspace, "note.final", "note")
        v1_artifact = next(artifact for artifact in history if store.read_text(artifact) == "# note v1")
        note_checkpoint = next(
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.artifact_kind == "note.final" and record.version_after == v1_artifact.version
        )
        note_rewind = rewind_checkpoint(note_checkpoint.id, workspace=workspace)
        assert (folder / "note.md").read_text(encoding="utf-8") == "# note v1"
        undo_group(note_rewind.rewind_group_id, workspace=workspace)
        assert (folder / "note.md").read_text(encoding="utf-8") == "# note v2"

    def test_screenshots_regeneration_with_unchanged_all_pages_and_frame_blocks_rewind(
        self, api, created, monkeypatch
    ):
        from app.document_parsing.sidenote_handler import record_recording_page_analysis
        from app.kernel.artifact_legacy import ensure_task_artifacts, record_frame_files, record_frame_lists
        from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
        from app.kernel.checkpoints import CheckpointUnavailable, undo_group
        from app.shared.path_helper import get_app_dir

        client, username, folder = api
        app_folder = Path(get_app_dir(f"users/{username}/tasks/test-task"))
        shutil.copytree(folder, app_folder, dirs_exist_ok=True)
        folder = app_folder

        def resolve_folder(user: str, task_folder: str) -> str:
            if user == username and task_folder == "test-task":
                return str(folder)
            raise HTTPException(status_code=404, detail="Task folder not found")

        monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", resolve_folder)
        old_payload = {"frame_001": {"detailed_markdown": "same frame"}}
        task = _seed_screenshot_source_task(username, folder)
        created.append(task.id)
        old_frame = folder / "frames" / "frame_001.jpg"
        old_frame.write_bytes(b"new jpg")
        (folder / "frames" / "all_pages.json").write_text(json.dumps(old_payload), encoding="utf-8")
        record_frame_lists(str(folder), ["frame_001.jpg"], ["frame_001.jpg"])
        record_frame_files(
            str(folder),
            [str(old_frame)],
            selected_names=["frame_001.jpg"],
            producer="recipe:recording",
        )
        old_artifact = record_recording_page_analysis(str(folder), old_payload)
        workspace = workspace_for_task_folder(str(folder))
        store = get_artifact_store()
        old_checkpoint = next(
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.artifact_kind == "recording.page_analysis"
            and record.version_after == old_artifact.version
        )
        ensure_task_artifacts(str(folder))
        plan = _plan(client.get(CATALOG_URL).json(), {"screenshots"})
        before_ops = {record.id for record in store.list_workspace_checkpoints(workspace)}
        seen: dict = {}

        with (
            patch.object(
                stepwise_mod,
                "dispatch_recording_task",
                side_effect=_recording_dispatch(
                    folder,
                    created,
                    kind="screenshot",
                    total_tokens=4,
                    seen=seen,
                    frame_files=("frame_001.jpg",),
                    all_pages=old_payload,
                ),
            ),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        head = store.head(workspace, "recording.page_analysis", "all_pages")
        assert head is not None and head.version == old_artifact.version + 1
        assert store.read_json(head) == old_payload
        new_ops = [
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.id not in before_ops
        ]
        assert {record.artifact_kind for record in new_ops} == {"recording.page_analysis"}
        new_analysis = next(
            record for record in new_ops if record.artifact_kind == "recording.page_analysis"
        )
        assert new_analysis.group_id == seen["task_id"]
        assert new_analysis.version_after == old_artifact.version + 1

        listed = client.get("/api/checkpoints", params={"workspace": workspace})
        assert listed.status_code == 200, listed.text
        items = {item["id"]: item for item in listed.json()}
        assert items[old_checkpoint.id]["rewindable"] is False
        assert "幻灯片/帧已重新生成" in items[old_checkpoint.id]["rewind_reason"]

        frame_bytes_before = old_frame.read_bytes()
        all_pages_before = (folder / "frames" / "all_pages.json").read_text(encoding="utf-8")
        rewind = client.post(
            f"/api/checkpoints/{old_checkpoint.id}/rewind",
            headers={"x-test-user": username},
            json={"workspace": workspace},
        )
        assert rewind.status_code == 409, rewind.text
        assert "幻灯片/帧已重新生成" in rewind.json()["detail"]
        undo = client.post(
            f"/api/checkpoints/groups/{seen['task_id']}/undo",
            headers={"x-test-user": username},
            json={"workspace": workspace},
        )
        assert undo.status_code == 409, undo.text
        assert "幻灯片/帧已重新生成" in undo.json()["detail"]
        with pytest.raises(CheckpointUnavailable, match="幻灯片/帧已重新生成"):
            undo_group(seen["task_id"], workspace=workspace)
        head_after = store.head(workspace, "recording.page_analysis", "all_pages")
        assert head_after is not None and head_after.version == head.version
        assert old_frame.read_bytes() == frame_bytes_before
        assert (folder / "frames" / "all_pages.json").read_text(encoding="utf-8") == all_pages_before

    def test_failed_directory_restore_keeps_the_backup(self, tmp_path, monkeypatch):
        folder = tmp_path / "note"
        staging = folder / ".stepwise" / "source-task"
        for root, content in [(folder, b'{"old": {}}'), (staging, b'{"new": {}}')]:
            (root / "frames").mkdir(parents=True)
            (root / "frames" / "all_pages.json").write_bytes(content)
        backup = tmp_path / "backup"
        backup.mkdir()
        monkeypatch.setattr(stepwise_mod.tempfile, "mkdtemp", lambda **kwargs: str(backup))

        def fail_pending_write(output):
            monkeypatch.setattr(path_helper.UniversalFileHandler, "write_bytes", lambda *args, **kwargs: False)
            raise OSError("pending output write failed")

        with pytest.raises(RuntimeError, match="Could not store all_pages.json"):
            stepwise_mod._commit_dir(
                str(folder),
                str(staging),
                lambda: False,
                name="frames",
                empty_message="missing frames",
                missing_pages_message="missing pages",
                after_swap=fail_pending_write,
            )

        assert (backup / "all_pages.json").read_bytes() == b'{"old": {}}'

    @pytest.mark.parametrize(("step", "failure"), [("slides", "registration"), ("transcript", "unreadable")])
    def test_source_commit_recovers_from_index_and_storage_failures(
        self, api, created, monkeypatch, step, failure
    ):
        from app.kernel.artifact_legacy import ensure_task_artifacts
        from app.kernel.artifacts import get_artifact_store, stale_artifacts, workspace_for_task_folder

        client, username, folder = api
        if step == "slides":
            task = _seed_slides_source_task(client, username, folder)
            (folder / "slides_img" / "page_001.png").write_bytes(b"old png")
            (folder / "abcdef01.pdf").write_bytes(b"old PDF copy")
            (folder / "pdf_manifest.json").write_text(
                '{"abcdef01": {"hash_name": "abcdef01.pdf", "original_name": "old.pdf"}}'
            )
            target = folder / "slides_img" / "all_pages.json"
            kind, key = "slides.page_analysis", "all_pages"
            dispatch = _slides_dispatch(folder, created)
            dispatch_name = "dispatch_slides_task"
        else:
            task = _seed_screenshot_source_task(username, folder)
            (folder / "frames" / "frame_001.jpg").write_bytes(b"old jpg")
            (folder / "transcription.txt").write_bytes(b"old text")
            (folder / "transcript.input.json").write_bytes(b'{"run": "old"}')
            dispatch_name = "dispatch_recording_task"
            target = folder / "transcription.vtt"
            chunk = folder / ".artifacts" / "transcript_chunks" / "chunk_00000.json"
            chunk.parent.mkdir(parents=True, exist_ok=True)
            chunk.write_bytes(b"{}")
            kind, key = "recording.transcript", "transcript"
            dispatch = _recording_dispatch(folder, created, kind="transcript")
        created.append(task.id)
        monkeypatch.setattr(stepwise_mod, dispatch_name, dispatch)
        ensure_task_artifacts(str(folder))
        plan = _plan(client.get(CATALOG_URL).json(), {step})
        store = get_artifact_store()
        workspace = workspace_for_task_folder(str(folder))
        old_head = store.head(workspace, kind, key)
        assert old_head is not None

        def source_heads():
            return {
                (head.kind, head.key): head.id
                for head in store.list_heads(workspace)
                if head.kind.startswith(("slides.", "recording."))
            }

        def source_files():
            return {
                path.relative_to(folder): path.read_bytes()
                for path in folder.rglob("*")
                if path.is_file() and path.relative_to(folder).parts[0] not in {".artifacts", ".regenerate"}
            }

        before = source_files()
        before_heads = source_heads()
        handler = path_helper.UniversalFileHandler
        attempts: list[str] = []
        with monkeypatch.context() as fault:
            if failure == "registration":
                put_json = type(store).put_json

                def unavailable(self, workspace_id, artifact_kind, *args, **kwargs):
                    if workspace_id == workspace and artifact_kind == kind:
                        attempts.append(artifact_kind)
                        raise OSError("source registration failed")
                    return put_json(self, workspace_id, artifact_kind, *args, **kwargs)

                fault.setattr(type(store), "put_json", unavailable)
            else:
                read = handler.read_local_copy

                def unreadable(path, *args, **kwargs):
                    if Path(path) == target and target.read_bytes() != before[target.relative_to(folder)]:
                        return None
                    return read(path, *args, **kwargs)

                fault.setattr(handler, "read_local_copy", unreadable)

            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])
        event = _events(response)[-1]
        if failure == "registration":
            from app.note_generation.step_inputs import load_note_sources

            assert event["type"] == "done", event
            assert attempts == [kind, kind]
            assert store.head(workspace, kind, key).id == old_head.id
            pages = load_note_sources(str(folder)).slides
            assert pages == {k: v["detailed_markdown"] for k, v in json.loads(target.read_text()).items()}
        else:
            assert event["type"] == "error" and event["step_id"] == step, event
            assert source_files() == before
            assert source_heads() == before_heads
            assert chunk.read_bytes() == b"{}"
            retry = _post(client, plan)
            created.append(retry.headers["X-Task-Id"])
            assert _events(retry)[-1]["type"] == "done"
        head = store.head(workspace, kind, key)
        assert head is not None and head.id != old_head.id
        assert (kind, key) not in stale_artifacts(str(folder), kind)
        if step == "transcript":
            assert "stepwise_regeneration" not in head.input_lineage
            assert not chunk.exists()
            assert store.read_json(head) == {"format": "vtt", "content": target.read_text()}
            assert target.read_text().endswith("new words\n")
        else:
            assert head.input_lineage["stepwise_regeneration"] is True
            assert store.read_json(head) == json.loads(target.read_text())
            assert (folder / "slides_img" / "page_001.png").read_bytes() == b"new png"
            assert not (folder / "abcdef01.pdf").exists()
            image = store.head(workspace, "slides.pages", "page_001")
            assert image is not None
            assert any(
                ref["kind"] == image.kind and ref["key"] == image.key and ref["sha256"] == image.content_ref["sha256"]
                for ref in head.input_lineage["inputs"]
            )

class TestStepwiseCommitLock:
    def _flaky_lock(self, monkeypatch, *, persistent: bool):
        from contextlib import contextmanager

        from app.persistence import locking
        from app.persistence.locking import NamedLockTimeout

        monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
        attempts = {"count": 0}
        real_lock = stepwise_mod.folder_projection_lock

        @contextmanager
        def flaky(kind_name, folder_path):
            attempts["count"] += 1
            if persistent or attempts["count"] == 1:
                raise NamedLockTimeout(f"artifact-projection:{kind_name}:test")
            with real_lock(kind_name, folder_path):
                yield

        monkeypatch.setattr(stepwise_mod, "folder_projection_lock", flaky)
        return attempts

    def test_first_lock_timeout_retries_and_commits(self, api, created, monkeypatch):
        client, username, folder = api
        task = _seed_screenshot_source_task(username, folder)
        plan = _plan(client.get(CATALOG_URL).json(), {"screenshots"})
        dispatch = _recording_dispatch(folder, created, kind="screenshot", total_tokens=4)
        created.append(task.id)
        attempts = self._flaky_lock(monkeypatch, persistent=False)

        with (
            patch.object(stepwise_mod, "dispatch_recording_task", side_effect=dispatch),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        assert response.status_code == 200, response.text
        assert _events(response)[-1]["type"] == "done"
        assert attempts["count"] == 2
        committed = json.loads((folder / "frames" / "all_pages.json").read_text(encoding="utf-8"))
        assert committed == {"frame_001": {"detailed_markdown": "new frame"}}

    def test_persistent_lock_timeout_restores_slides_and_manifest(self, api, created, monkeypatch):
        client, username, folder = api
        old_payload = {"page_001": {"detailed_markdown": "old slide"}}
        target = folder / "slides_img"
        (target / "all_pages.json").write_text(json.dumps(old_payload), encoding="utf-8")
        (target / "page_001.png").write_bytes(b"old png")
        (folder / "pdf_manifest.json").write_text('{"old": true}', encoding="utf-8")
        task = _seed_slides_source_task(client, username, folder)
        plan = _plan(client.get(CATALOG_URL).json(), {"slides"})
        dispatch = _slides_dispatch(folder, created)
        created.append(task.id)
        attempts = self._flaky_lock(monkeypatch, persistent=True)

        with (
            patch.object(stepwise_mod, "dispatch_slides_task", side_effect=dispatch),
            patch.object(streaming_mod.note_store, "save_note"),
        ):
            response = _post(client, plan)
        created.append(response.headers["X-Task-Id"])

        events = _events(response)
        assert events[-1]["type"] == "error"
        assert events[-1]["step_id"] == "slides"
        assert attempts["count"] == 3
        assert json.loads((target / "all_pages.json").read_text(encoding="utf-8")) == old_payload
        assert (target / "page_001.png").read_bytes() == b"old png"
        assert (folder / "pdf_manifest.json").read_text(encoding="utf-8") == '{"old": true}'


def _stored_chaptered_folder(root):
    """A chaptered note whose files are in object storage, with real storage enabled."""
    folder = _chaptered_folder(root)
    for path in sorted(folder.rglob("*")):
        if path.is_file():
            assert path_helper.UniversalFileHandler.upload_file(str(path))
    return folder


@pytest.mark.parametrize(
    ("operation", "relative", "calls"),
    [
        ("GetObject", "note_parts/ch_02.md", []),
        ("PutObject", "note_parts/ch_01.md", ["Intro"]),
    ],
)
def test_a_storage_fault_stops_the_remaining_chapter_calls(
    api, data_tmp_path, monkeypatch, failing_storage, operation, relative, calls
):
    client, _username, _local_folder = api
    monkeypatch.setattr(path_helper, "use_object_storage", storage_utils.use_object_storage)
    monkeypatch.setattr(stepwise_mod, "CONCURRENCY", 1)
    folder = _stored_chaptered_folder(data_tmp_path)
    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", lambda _user, _folder: str(folder))
    agent = StreamingFakeAgent({"Intro": ["## Intro\n\nnew intro"], "Graphs": ["## Graphs\n\nnew graphs"]})
    catalog = client.get(CATALOG_URL).json()
    plan = _plan(catalog, {"chapter:1", "chapter:2"})
    # A kept chapter is read before the other one is written, so the read fault keeps chapter 2.
    if operation == "GetObject":
        plan = _plan(catalog, {"chapter:1"})

    with (
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
        failing_storage(operation, f"test-task/{relative}"),
    ):
        response = _post(client, plan)

    events = _events(response)
    assert any(event["type"] == "error" for event in events), response.text
    assert len(agent.calls) == len(calls)
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Previous note\n\nold content"


@pytest.mark.usefixtures("self_hosted_edition")
def test_repair_only_with_nothing_to_fix_does_not_require_a_provider(
    authenticated_client_with_user, folder, created, monkeypatch
):
    from app.core.config import settings
    from app.note_generation.chaptered import render_check

    client, _ = authenticated_client_with_user
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(
        render_check,
        "_run_check",
        lambda payload, timeout_for=None, **kwargs: {
            "issues": [],
            "blocks": [{"id": "b1", "text": payload.get("markdown", ""), "gap": ""}],
        },
    )
    with (
        patch.object(note_routes, "resolve_task_folder_or_raise", side_effect=lambda u, t: str(folder)),
        patch.object(streaming_mod.note_store, "save_note", side_effect=_save_note_to(folder)),
    ):
        plan = _plan(client.get(CATALOG_URL).json(), {"repair"})
        response = _post(client, plan)
    if "X-Task-Id" in response.headers:
        created.append(response.headers["X-Task-Id"])

    assert response.status_code == 200, response.text
    events = _events(response)
    assert events[-1]["type"] == "done"
    assert events[-1]["updated"] is True
    assert "old intro" in (folder / "note.md").read_text(encoding="utf-8")
