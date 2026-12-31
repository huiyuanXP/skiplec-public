"""The ``note.generate`` recipe: paid calls, checkpoints, cancellation, concurrency and catalog reads."""

import asyncio
import json
import os
import signal
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import helpers, processors
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import InsufficientBalanceError
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.usage import Usage
from app.note_generation.chaptered import pipeline, recipe, render_check
from app.note_generation.chaptered.models import Chapter, Outline
from app.note_generation.chaptered.pipeline import generate_chaptered_note, plan_outline
from app.note_generation.chaptered.render_check import REPAIR_SYSTEM
from app.note_generation.chaptered.writer import GenerationCancelled
from app.notes import note_store
from app.shared.agents_bridge import AgentBridgeError
from tests.note_generation.test_chaptered_writer import (
    PADDING_KEYS,
    TEXTS,
    _outline,
    _outline_reply,
)

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

USERNAME = "testuser"
CLERK_USER_ID = "clerk_testuser"
MODEL = "m"
USAGE_RAW = {"input_tokens": 10, "output_tokens": 5}
USAGE = Usage(input_tokens=10, output_tokens=5)


def _outline_three() -> Outline:
    return Outline(
        lecture_title="CS1-L1-Search",
        summary="search",
        skipped_keys=list(PADDING_KEYS),
        chapters=[
            Chapter(
                id=1,
                title="Intro",
                summary="s1",
                slide_keys=["aaaa0000_001", "aaaa0000_002"],
                context_keys=["aaaa0000_003"],
                max_chars=2000,
            ),
            Chapter(
                id=2,
                title="Graphs",
                summary="s2",
                slide_keys=["aaaa0000_003"],
                context_keys=["aaaa0000_002", "aaaa0000_004"],
                max_chars=2000,
            ),
            Chapter(
                id=3,
                title="Extra",
                summary="s3",
                slide_keys=["aaaa0000_004"],
                context_keys=["aaaa0000_003"],
                max_chars=2000,
            ),
        ],
    )


def _slides_folder(folder: Path, pages: dict[str, dict[str, str]] | None = None) -> str:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "slides_img").mkdir(exist_ok=True)
    payload = pages or {key: {"detailed_markdown": value} for key, value in TEXTS.items()}
    (folder / "slides_img" / "all_pages.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return str(folder)


def _fake_check(payload, timeout_for=None, **_kwargs):
    if "markdown" in payload:
        return {"blocks": [{"id": "block", "text": payload["markdown"], "gap": ""}], "issues": []}
    return {"issues": []}


class Model:
    """Fake model boundary: counts outline, chapter and repair calls separately."""

    def __init__(
        self,
        outline: Outline,
        *,
        log_path: Path | None = None,
        on_chapter=None,
        fail: dict[str, BaseException] | None = None,
        reply_outline: Outline | None = None,
    ):
        self.outline = outline
        self.titles = [chapter.title for chapter in outline.chapters]
        self.reply = _outline_reply(reply_outline or outline)
        self.outline_calls = 0
        self.chapter_calls: list[str] = []
        self.repair_calls = 0
        self.log_path = log_path
        self.on_chapter = on_chapter
        self.fail = fail or {}
        self.lock = threading.Lock()

    def counts(self) -> tuple[int, int, int]:
        with self.lock:
            return (self.outline_calls, len(self.chapter_calls), self.repair_calls)

    def calls(self) -> list[str]:
        with self.lock:
            return list(self.chapter_calls)

    def _log(self, line: str) -> None:
        if self.log_path is not None:
            with self.log_path.open("a", encoding="utf-8") as target:
                target.write(line + "\n")
                target.flush()
                os.fsync(target.fileno())

    def complete(self, messages, model, effort, **_kwargs):
        with self.lock:
            self.outline_calls += 1
        self._log("outline")
        return self.reply, USAGE

    def stream(self, payload, on_event=None, *, timeout, env=None, cancel_event=None):
        if "edit_block" in payload.get("tools", []):
            with self.lock:
                self.repair_calls += 1
            self._log("repair")
            return {
                "final_text": "",
                "steps": [],
                "usage": USAGE_RAW,
                "tool_context": payload["tool_context"],
            }
        title = next(title for title in self.titles if f"## {title}" in payload["messages"][0]["content"])
        with self.lock:
            self.chapter_calls.append(title)
        self._log(f"chapter:{title}")
        if self.on_chapter is not None:
            self.on_chapter(title, payload)
        if title in self.fail:
            raise self.fail[title]
        draft = f"## {title}\n\n{title} body"
        Path(payload["tool_context"]["draft_path"]).write_text(draft, encoding="utf-8")
        return {"final_text": "DONE", "steps": [], "usage": USAGE_RAW}


@contextmanager
def patched_model(model: Model):
    with (
        patch.object(recipe_runner, "complete", model.complete),
        patch.object(recipe_runner, "run_agent_stream", model.stream),
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(render_check, "_run_check", _fake_check),
    ):
        yield


def _generate(folder: str, **kwargs):
    kwargs.setdefault("retry_wait", 0)
    kwargs.setdefault("convert_images", False)
    kwargs.setdefault("lecture_name", "CS1-L1")
    return generate_chaptered_note(folder, MODEL, **kwargs)


def test_cancel_after_outline_resumes_without_paying_again(tmp_path):
    folder = _slides_folder(tmp_path)
    stop = threading.Event()
    model = Model(_outline())

    def on_event(event):
        if event["type"] == "outline":
            stop.set()

    with patched_model(model):
        with pytest.raises(GenerationCancelled):
            _generate(folder, should_stop=stop.is_set, on_event=on_event)
    assert model.counts() == (1, 0, 0)
    assert (Path(folder) / "note_parts" / "generation.json").exists()

    stop.clear()
    with patched_model(model):
        markdown, _manifest = _generate(folder, reuse=False)
    assert model.counts() == (1, 2, 0)
    assert markdown.startswith("# CS1-L1-Search\n\n## Intro")
    assert "## Graphs" in markdown
    assert not (Path(folder) / "note_parts" / "generation.json").exists()


def test_one_chapter_error_then_retry_calls_only_that_chapter(tmp_path):
    folder = _slides_folder(tmp_path)
    model = Model(_outline(), fail={"Graphs": AgentBridgeError("invalid model")})

    with patched_model(model):
        first, manifest = _generate(folder)
    assert model.counts() == (1, 2, 0)
    assert [chapter.status for chapter in manifest.chapters] == ["done", "fallback"]
    assert "## Graphs" in first

    model.fail.clear()
    with patched_model(model):
        second, manifest = _generate(folder, reuse=True)
    assert model.counts() == (1, 3, 0)
    assert sorted(model.calls()) == ["Graphs", "Graphs", "Intro"]
    assert [chapter.status for chapter in manifest.chapters] == ["done", "done"]
    assert "## Graphs\n\nGraphs body" in second
    workspace = workspace_for_task_folder(folder)
    assert len(get_artifact_store().history(workspace, "note.chapter", "ch_01")) == 1

    with patched_model(model):
        _generate(folder, outline=_outline(), reuse=True)
        assert model.counts() == (1, 3, 0)
        _generate(folder, outline=_outline(max_chars=1800), reuse=True)
    assert sorted(model.calls()[3:]) == ["Graphs", "Intro"]


def _crash_on_second_chapter(folder: str):
    model = Model(_outline(), log_path=Path(folder) / "calls.log", on_chapter=_kill_on("Graphs"))
    with patched_model(model):
        _generate(folder, concurrency=1)


def _kill_on(title: str):
    def kill(called: str, _payload):
        if called == title:
            os.kill(os.getpid(), signal.SIGKILL)

    return kill


def test_killed_process_retry_resumes_from_saved_checkpoints(tmp_path):
    folder = _slides_folder(tmp_path)
    code = (
        "from tests.note_generation.test_generation_recipe import _crash_on_second_chapter;"
        " import sys; _crash_on_second_chapter(sys.argv[1])"
    )
    # The child imports the whole app, 15 s on a busy machine; the limit only stops a hang.
    child = subprocess.run([sys.executable, "-c", code, folder], timeout=120, check=False)
    assert child.returncode == -signal.SIGKILL
    assert (Path(folder) / "calls.log").read_text(encoding="utf-8").splitlines() == [
        "outline",
        "chapter:Intro",
        "chapter:Graphs",
    ]

    model = Model(_outline())
    with patched_model(model):
        markdown, _manifest = _generate(folder, concurrency=1)
    assert model.counts() == (0, 1, 0)
    assert model.calls() == ["Graphs"]
    assert "## Intro" in markdown and "## Graphs" in markdown


def _delete_tasks(*task_ids: str) -> None:
    with Session(engine) as session:
        for task_id in task_ids:
            job = session.get(TaskJob, task_id)
            if job is not None:
                session.delete(job)
        session.commit()


def test_duplicate_task_delivery_after_completion_calls_no_model(tmp_path, monkeypatch):
    folder = Path(_slides_folder(tmp_path / "task"))
    slides = task_manager.create_task(
        task_type=TaskType.SLIDES,
        model=MODEL,
        original_filename="slides.pdf",
        clerk_user_id=CLERK_USER_ID,
        short_id=folder.name,
    )
    recording = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=MODEL,
        original_filename="lecture.mp4",
        clerk_user_id=CLERK_USER_ID,
        short_id=folder.name,
    )
    note = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model=MODEL,
        original_filename="note",
        clerk_user_id=CLERK_USER_ID,
        short_id=folder.name,
    )
    for task in (slides, recording):
        task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
    monkeypatch.setattr(helpers, "get_user_id_by_username", lambda _name: CLERK_USER_ID)
    monkeypatch.setattr(processors, "needs_s3_download", lambda _folder: False)
    monkeypatch.setattr(
        processors.gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(endpoint_id="dmxapi"),
    )

    saved = []

    def save(folder_path, content, **_kwargs):
        saved.append((folder_path, content))
        Path(folder_path, "note.md").write_text(content, encoding="utf-8")

    monkeypatch.setattr(note_store, "save_note_in_folder", save)
    model = Model(_outline())

    async def deliver():
        await processors.generate_note_task(
            slides.id,
            recording.id,
            str(folder),
            MODEL,
            USERNAME,
            note_task_id=note.id,
            mode="chaptered",
        )

    try:
        with patched_model(model):
            asyncio.run(deliver())
            assert task_manager.get_task(note.id).status == TaskStatus.COMPLETED
            assert model.counts() == (1, 2, 0)
            asyncio.run(deliver())
        assert model.counts() == (1, 2, 0)
        assert len(saved) == 1
    finally:
        _delete_tasks(slides.id, recording.id, note.id)


def test_two_concurrent_requests_pay_once(tmp_path):
    folder = _slides_folder(tmp_path)
    started = threading.Event()
    second_waiting = threading.Event()
    release = threading.Event()
    original_lock = recipe_runner.paid_stage_lock
    model = Model(_outline())
    original_complete = model.complete

    def blocking_complete(messages, model_name, effort, **kwargs):
        started.set()
        assert release.wait(5)
        return original_complete(messages, model_name, effort, **kwargs)

    def tracked_lock(kind, folder_path, *, should_stop, wait):
        if wait:
            second_waiting.set()
        return original_lock(kind, folder_path, should_stop=should_stop, wait=wait)

    model.complete = blocking_complete
    with patched_model(model), patch.object(recipe_runner, "paid_stage_lock", tracked_lock):
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(_generate, folder, reuse=False)
            assert started.wait(5)
            second = pool.submit(_generate, folder, reuse=False)
            assert second_waiting.wait(5)
            assert not second.done()
            release.set()
            markdown_one, manifest_one = first.result(timeout=10)
            markdown_two, manifest_two = second.result(timeout=10)
    assert model.counts() == (1, 2, 0)
    assert markdown_one == markdown_two
    assert manifest_one.usage.input_tokens > 0
    assert manifest_two.usage == Usage()


def test_insufficient_balance_stops_queue_and_top_up_finishes_remaining(tmp_path, monkeypatch):
    folder = _slides_folder(tmp_path)
    refusal = InsufficientBalanceError("balance below zero")
    balance_ok = threading.Event()
    model = Model(_outline_three(), fail={"Graphs": AgentBridgeError("503 overloaded")})

    def balance_refusal(clerk_user_id):
        return None if balance_ok.is_set() else refusal

    monkeypatch.setattr(recipe_runner, "balance_refusal", balance_refusal)
    with patched_model(model):
        with pytest.raises(InsufficientBalanceError) as caught:
            _generate(folder, concurrency=1)
    assert caught.value is refusal
    assert model.counts() == (1, 2, 0)
    assert model.calls() == ["Intro", "Graphs"]
    assert (Path(folder) / "note_parts" / "generation.json").exists()

    model.fail.clear()
    balance_ok.set()
    with patched_model(model):
        markdown, manifest = _generate(folder, concurrency=1, reuse=False)
    assert model.counts() == (1, 4, 0)
    assert model.calls() == ["Intro", "Graphs", "Graphs", "Extra"]
    assert [chapter.status for chapter in manifest.chapters] == ["done", "done", "done"]
    assert all(title in markdown for title in ("## Intro", "## Graphs", "## Extra"))
    assert not (Path(folder) / "note_parts" / "generation.json").exists()


def test_note_save_failure_retry_calls_no_model(tmp_path, monkeypatch):
    folder = _slides_folder(tmp_path)
    model = Model(_outline())
    real_save = note_store.save_note_in_folder
    attempts: list[str] = []

    def save(folder_path, content, **kwargs):
        attempts.append(folder_path)
        if len(attempts) == 1:
            raise RuntimeError("disk full")
        return real_save(folder_path, content, **kwargs)

    monkeypatch.setattr(note_store, "save_note_in_folder", save)
    with patched_model(model):
        with pytest.raises(RuntimeError, match="disk full"):
            _generate(folder)
    assert model.counts() == (1, 2, 0)
    assert (Path(folder) / "note_parts" / "generation.json").exists()
    assert (Path(folder) / "note_parts" / "repair" / "final.md").exists()
    assert (Path(folder) / "note_parts" / "repair" / "final.meta.json").exists()

    with patched_model(model):
        markdown, _manifest = _generate(folder, reuse=False)
    assert model.counts() == (1, 2, 0)
    assert len(attempts) == 2
    assert "## Intro" in markdown and "## Graphs" in markdown
    assert not (Path(folder) / "note_parts" / "generation.json").exists()


def test_edited_outline_survives_failure_and_continues_with_it(tmp_path):
    folder = _slides_folder(tmp_path)
    edited = _outline().model_copy(
        update={
            "chapters": [
                _outline().chapters[0].model_copy(update={"title": "Edited Intro"}),
                _outline().chapters[1].model_copy(update={"title": "Edited Graphs"}),
            ]
        }
    )
    stop = threading.Event()
    model = Model(edited)

    def on_event(event):
        if event["type"] == "chapter_done" and event["chapter_id"] == 1:
            stop.set()

    with patched_model(model):
        with pytest.raises(GenerationCancelled):
            _generate(folder, outline=edited, should_stop=stop.is_set, on_event=on_event, concurrency=1)
    assert model.counts() == (0, 1, 0)
    assert model.calls() == ["Edited Intro"]

    stop.clear()
    with patched_model(model):
        markdown, manifest = _generate(folder, reuse=False, concurrency=1)
    assert model.counts() == (0, 2, 0)
    assert model.calls() == ["Edited Intro", "Edited Graphs"]
    assert [chapter.status for chapter in manifest.chapters] == ["done", "done"]
    assert "## Edited Intro" in markdown and "## Edited Graphs" in markdown
    saved_outline = Outline.model_validate_json((Path(folder) / "note_parts" / "outline.json").read_text())
    assert [chapter.title for chapter in saved_outline.chapters] == ["Edited Intro", "Edited Graphs"]


def test_asking_for_a_new_outline_after_an_interrupted_generation_calls_the_model(tmp_path):
    folder = _slides_folder(tmp_path)
    stop = threading.Event()
    model = Model(_outline())

    def on_event(event):
        if event["type"] == "outline":
            stop.set()

    with patched_model(model):
        with pytest.raises(GenerationCancelled):
            _generate(folder, should_stop=stop.is_set, on_event=on_event)
        resumed = plan_outline(folder, MODEL, lecture_name="CS1-L1", reuse=False, resume=True)
        assert resumed.reused
        assert model.counts() == (1, 0, 0)
        retried = plan_outline(folder, MODEL, lecture_name="CS1-L1", reuse=False, save=False)
    assert not retried.reused
    assert model.counts() == (2, 0, 0)


def test_recipe_and_goal_operations_expose_note_generate(unified_authenticated_client):
    goal = unified_authenticated_client.post("/api/operations/goal.get", json={"name": "note.generate"})
    assert goal.status_code == 200, goal.text
    [brief] = goal.json()["goals"]
    assert brief["name"] == brief["recipe"] == "note.generate"
    assert brief["sources"] == ["slides.page_analysis", "recording.page_analysis", "recording.transcript"]
    assert brief["target"] == "note.final"

    recipe = unified_authenticated_client.post("/api/operations/recipe.get", json={"name": "note.generate"})
    assert recipe.status_code == 200, recipe.text
    detail = recipe.json()
    assert detail["name"] == "note.generate"
    steps = detail["steps"]
    assert [step["name"] for step in steps] == ["outline", "chapters", "merge", "repair"]
    assert [step["produces"] for step in steps] == [
        "note.outline",
        "note.chapter",
        "note.merged",
        "note.final",
    ]
    assert steps[0]["output_format"] == "json" and steps[0]["output_schema"] is not None
    assert steps[1]["per"] == "chapter" and steps[1]["output_format"] == "markdown"
    assert steps[3]["prompt"] == REPAIR_SYSTEM
    assert all(step["tools"] == [] for step in steps)


OLD_OUTLINE_META = """{
  "input_sha256": "d8d17106436d51ead2eebd8f783885377618a478291601fd9020c12b596e0e96",
  "fallback": null,
  "content_sha256": "7af1deee1e588f9c6e0d73f9908355dfccf734aa7ef5a72a878012884c0c6459"
}"""

OLD_OUTLINE = """{
  "lecture_title": "CS1-L1-Search",
  "summary": "search",
  "glossary": [],
  "chapters": [
    {
      "id": 1,
      "title": "Intro",
      "summary": "s1",
      "slide_keys": [
        "aaaa0000_001",
        "aaaa0000_002"
      ],
      "context_keys": [
        "aaaa0000_003"
      ],
      "time_range": null,
      "max_chars": 2000,
      "refers_to": []
    },
    {
      "id": 2,
      "title": "Graphs",
      "summary": "s2",
      "slide_keys": [
        "aaaa0000_003",
        "aaaa0000_004"
      ],
      "context_keys": [
        "aaaa0000_002"
      ],
      "time_range": null,
      "max_chars": 2000,
      "refers_to": []
    }
  ],
  "skipped_keys": [
    "aaaa0000_005",
    "aaaa0000_006",
    "aaaa0000_007",
    "aaaa0000_008",
    "aaaa0000_009",
    "aaaa0000_010",
    "aaaa0000_011",
    "aaaa0000_012",
    "aaaa0000_013",
    "aaaa0000_014",
    "aaaa0000_015",
    "aaaa0000_016"
  ]
}"""

OLD_SOURCE_INDEX = """{
  "task_folder": "/tasks/old-note",
  "items": [
    {
      "key": "aaaa0000_001",
      "kind": "slide",
      "order": 0,
      "t_sec": null,
      "title": "T1",
      "preview": "# T1\n\npage 1\nmaterial material material material material material material material material material material material material material material material material material material material materia",
      "chars": 913
    },
    {
      "key": "aaaa0000_002",
      "kind": "slide",
      "order": 1,
      "t_sec": null,
      "title": "T2",
      "preview": "# T2\n\npage 2\nmaterial material material material material material material material material material material material material material material material material material material material materia",
      "chars": 913
    },
    {
      "key": "aaaa0000_003",
      "kind": "slide",
      "order": 2,
      "t_sec": null,
      "title": "T3",
      "preview": "# T3\n\npage 3\nmaterial material material material material material material material material material material material material material material material material material material material materia",
      "chars": 913
    },
    {
      "key": "aaaa0000_004",
      "kind": "slide",
      "order": 3,
      "t_sec": null,
      "title": "T4",
      "preview": "# T4\n\npage 4\nmaterial material material material material material material material material material material material material material material material material material material material materia",
      "chars": 913
    },
    {"key": "aaaa0000_005", "kind": "slide", "order": 4, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_006", "kind": "slide", "order": 5, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_007", "kind": "slide", "order": 6, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_008", "kind": "slide", "order": 7, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_009", "kind": "slide", "order": 8, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_010", "kind": "slide", "order": 9, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_011", "kind": "slide", "order": 10, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_012", "kind": "slide", "order": 11, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_013", "kind": "slide", "order": 12, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_014", "kind": "slide", "order": 13, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_015", "kind": "slide", "order": 14, "t_sec": null, "title": "", "preview": "", "chars": 0},
    {"key": "aaaa0000_016", "kind": "slide", "order": 15, "t_sec": null, "title": "", "preview": "", "chars": 0}
  ],
  "transcript": [],
  "duration_sec": null
}"""

OLD_CH1_BODY = "## Intro\n\nIntro old body"
OLD_CH1_META = """{
  "chapter_id": 1,
  "status": "done",
  "chars": 24,
  "attempts": 1,
  "rewrite_rounds": 0,
  "model": "m",
  "degraded": false,
  "input_sha256": "8f404ef20b882850a8f0f54620af9b4a67d0f7caca7e08eae7314b4cd1dcf91d",
  "usage": {
    "input_tokens": 10,
    "output_tokens": 5,
    "cache_read_tokens": 0,
    "cache_write_tokens": 0,
    "cost_usd": 0.0
  },
  "latency_s": 0.25,
  "error": null,
  "content_sha256": "da9c1283c836cae83b04b4556cbe7f6dec0f2c326342532c000bfb98e195f330"
}"""

OLD_CH2_BODY = "## Graphs\n\nGraphs old body"
OLD_CH2_META = """{
  "chapter_id": 2,
  "status": "done",
  "chars": 26,
  "attempts": 1,
  "rewrite_rounds": 0,
  "model": "m",
  "degraded": false,
  "input_sha256": "b39ca9a4e3a3a2c6e141bf161dcf02a0132483058bea244c18f1d345d98c1b5c",
  "usage": {
    "input_tokens": 10,
    "output_tokens": 5,
    "cache_read_tokens": 0,
    "cache_write_tokens": 0,
    "cost_usd": 0.0
  },
  "latency_s": 0.25,
  "error": null,
  "content_sha256": "7e1330e130f243a7b4ee06be2cab3df8845ae0a7ac7233aad794f671a2bc5d37"
}"""

OLD_REPAIR_FINAL = "# CS1-L1-Search\n\n## Intro\n\nIntro old body\n\n## Graphs\n\nGraphs old body"


def test_old_format_checkpoint_files_are_reused_directly(tmp_path):
    folder = Path(_slides_folder(tmp_path))
    parts = folder / "note_parts"
    repair = parts / "repair"
    repair.mkdir(parents=True)
    files = {
        parts / "source_index.json": OLD_SOURCE_INDEX,
        parts / "outline.json": OLD_OUTLINE,
        parts / "outline.meta.json": OLD_OUTLINE_META,
        parts / "ch_01.md": OLD_CH1_BODY,
        parts / "ch_01.meta.json": OLD_CH1_META,
        parts / "ch_02.md": OLD_CH2_BODY,
        parts / "ch_02.meta.json": OLD_CH2_META,
        repair / "final.md": OLD_REPAIR_FINAL,
    }
    for path, content in files.items():
        path.write_text(content, encoding="utf-8")
    model = Model(_outline())

    with patched_model(model):
        markdown, manifest = _generate(str(folder), reuse=True)

    assert model.counts() == (0, 0, 0)
    assert manifest.usage == Usage()
    assert "## Intro\n\nIntro old body" in markdown
    assert "## Graphs\n\nGraphs old body" in markdown
    assert (parts / "source_index.json").read_text(encoding="utf-8") == OLD_SOURCE_INDEX
    assert (parts / "outline.json").read_text(encoding="utf-8") == OLD_OUTLINE
    assert (parts / "outline.meta.json").read_text(encoding="utf-8") == OLD_OUTLINE_META
    assert (parts / "ch_01.md").read_text(encoding="utf-8") == OLD_CH1_BODY
    assert (parts / "ch_01.meta.json").read_text(encoding="utf-8") == OLD_CH1_META
    assert (parts / "ch_02.md").read_text(encoding="utf-8") == OLD_CH2_BODY
    assert (parts / "ch_02.meta.json").read_text(encoding="utf-8") == OLD_CH2_META
    assert (repair / "final.meta.json").exists()


class TaggedModel(Model):
    tag = "OLD"

    def stream(self, payload, *args, **kwargs):
        reply = super().stream(payload, *args, **kwargs)
        path = Path(payload["tool_context"]["draft_path"])
        path.write_text(f"{path.read_text()} {self.tag}")
        return reply


def test_interrupted_redo_uses_only_chapters_from_this_generation(tmp_path):
    folder = _slides_folder(tmp_path)
    model = TaggedModel(_outline())
    with patched_model(model):
        old, _ = _generate(folder, reuse=False)
        assert old.count("body OLD") == 2
        model.tag = "NEW"
        model.fail["Graphs"] = AgentBridgeError("not authorized")
        with (
            patch.object(recipe_runner, "balance_refusal", return_value=InsufficientBalanceError("out of credit")),
            pytest.raises(InsufficientBalanceError),
        ):
            _generate(folder, reuse=False, concurrency=1)
        model.fail.clear()
        body, _ = _generate(folder, reuse=False)
    assert model.counts() == (2, 5, 0)
    assert model.calls()[-3:] == ["Intro", "Graphs", "Graphs"]
    assert body.count("body NEW") == 2 and "OLD" not in body


@pytest.mark.parametrize("has_note", [False, True])
def test_stream_recovers_legacy_parts_only_for_unfinished_notes(tmp_path, has_note):
    from app.document_parsing import streaming

    folder = _slides_folder(tmp_path / "CS1-L1")
    parts = Path(folder, "note_parts")
    parts.mkdir()
    for name, content in {
        "source_index.json": OLD_SOURCE_INDEX,
        "outline.json": OLD_OUTLINE,
        "outline.meta.json": OLD_OUTLINE_META,
        "ch_01.md": OLD_CH1_BODY,
        "ch_01.meta.json": OLD_CH1_META,
    }.items():
        (parts / name).write_text(content)
    if has_note:
        Path(folder, "note.md").write_text(OLD_REPAIR_FINAL)
    model = Model(_outline())

    def interrupt_upgrade(event):
        if event["type"] == "outline":
            raise GenerationCancelled("refresh after upgrading")

    with patched_model(model), patch.object(task_manager, "should_stop", return_value=False):
        if not has_note:
            with pytest.raises(GenerationCancelled):
                _generate(folder, reuse=False, on_event=interrupt_upgrade)
            assert model.counts() == (0, 0, 0)
        items = list(streaming._chaptered_pipeline_items(folder, MODEL, "中文", "", "", threading.Event(), task_id="retry"))
    body, _ = items[-1][1]
    assert model.counts() == ((1, 2, 0) if has_note else (0, 1, 0))
    assert ("Intro old body" in body) is not has_note
    assert "Graphs body" in body
    generation = json.loads((parts / "generation.json").read_text())
    assert generation == {"id": generation["id"], "task_id": "retry", "language": "中文", "model": MODEL}
    for name in ("outline", "ch_01", "ch_02", "repair/final"):
        assert json.loads((parts / f"{name}.meta.json").read_text())["generation"] == generation["id"]


@pytest.mark.parametrize(("error", "category"), [
    ("insufficient balance", "余额"),
    ("Endpoint not configured", "未配置"),
    ("Endpoint 'private' is disabled", "停用"),
    ("private" * 300 + " timed out", "超时"),
    ("maximum provider turn limit", "轮数"),
    ("internal private failure", "生成"),
], ids=["balance", "configuration", "disabled", "timeout", "turns", "internal"])
def test_fallback_shares_only_a_public_reason_with_the_stream(tmp_path, error, category):
    model = Model(_outline(), fail={"Graphs": AgentBridgeError(error)})
    events = []
    with patched_model(model):
        body, manifest = _generate(_slides_folder(tmp_path), on_event=events.append)
    failed = next(event for event in events if event.get("status") == "fallback")
    assert failed["type"] == "chapter_done" and category in failed["reason"]
    assert failed["reason"] in body and failed["reason"] in (tmp_path / "note_parts/ch_02.md").read_text()
    assert "private" not in body + json.dumps(events)
    assert "本章生成失败，请单独重试本章" in body
    assert model.counts() == (1, 1 + manifest.chapters[1].attempts, 0)


def test_rewrite_preserves_whole_note_repair_and_artifact(tmp_path):
    from app.note_generation.chaptered.regenerate import regenerate_chapter

    folder = _slides_folder(tmp_path)
    model = TaggedModel(_outline())
    repair = tmp_path / "note_parts/repair"
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    with patched_model(model):
        whole, _ = _generate(folder, reuse=False)
        previous = {p.name: p.read_bytes() for p in repair.iterdir()}
        model.tag = "NEW"
        section = regenerate_chapter(folder, model.outline, model.outline.chapters[0], MODEL)
    assert model.counts() == (1, 3, 0)
    assert "body NEW" in section.markdown and whole.count("body OLD") == 2
    assert (repair / "ch_01.md").read_text() == section.markdown
    assert (repair / "ch_01.meta.json").exists()
    assert {name: (repair / name).read_bytes() for name in previous} == previous
    assert store.read_text(store.head(workspace, "note.repair", "final")) == whole


def test_legacy_only_outline_keeps_user_title(tmp_path):
    from app.shared.path_helper import UniversalFileHandler

    folder = _slides_folder(tmp_path / "CS1-L1")
    parts = Path(folder, "note_parts")
    parts.mkdir()
    (parts / "source_index.json").write_text(OLD_SOURCE_INDEX)
    outline = json.loads(OLD_OUTLINE)
    outline["chapters"][0]["title"] = "Edited before upgrade"
    files = UniversalFileHandler.checkpoint_pair(
        str(parts / "outline.json"),
        json.dumps(outline, ensure_ascii=False, indent=2),
        str(parts / "outline.meta.json"),
        json.loads(OLD_OUTLINE_META),
    )
    UniversalFileHandler.write_checkpoints(files)
    model = Model(_outline())
    model.titles.append("Edited before upgrade")
    with patched_model(model):
        body, _ = _generate(folder, reuse=False)
    assert model.counts() == (0, 2, 0)
    assert "Edited before upgrade body" in body and "Graphs body" in body


def test_default_lecture_name_matches_review_and_reads_old_hash(tmp_path):
    folder = _slides_folder(tmp_path)
    model = Model(_outline())
    reviewed = pipeline.plan_reviewed_outline(folder, _outline(), model=MODEL)
    with patched_model(model):
        generated = plan_outline(folder, MODEL, save=False)
        legacy = pipeline.outline_input_sha256(reviewed.index, MODEL, "medium", "中文", None)
        recipe.save_outline(folder, reviewed.index, reviewed.outline, legacy)
        restored = plan_outline(folder, MODEL)
    assert generated.input_sha256 == reviewed.input_sha256
    assert restored.reused and restored.outline == reviewed.outline
    assert model.counts() == (1, 0, 0)


def test_kept_fallback_keeps_saved_body(tmp_path):
    from app.note_generation.chaptered.models import ChapterResult

    folder = _slides_folder(tmp_path)
    plan = pipeline.plan_reviewed_outline(folder, _outline(), model=MODEL)
    result = ChapterResult(chapter_id=1, status="fallback", input_sha256="old", model=MODEL)
    inputs = recipe.NoteInputs(
        index=plan.index,
        texts=plan.texts,
        aliases={},
        language="中文",
        kept={1: ("## Intro\n\nSaved placeholder", result)},
        repair=None,
        publish=False,
    )
    model = Model(_outline())
    with patched_model(model), pipeline.note_run(folder, recipe_runner.RunOptions(model=MODEL)) as run:
        body = run.execute(inputs, given={"outline": plan.outline}, until="merge")
    assert model.counts() == (0, 1, 0)
    assert "Saved placeholder" in body and "Graphs body" in body


def test_a_cancelled_outline_lets_the_waiting_request_reuse_its_paid_result(tmp_path):
    folder = _slides_folder(tmp_path)
    model = Model(_outline())
    with patched_model(model):
        _generate(folder, reuse=False)
    assert model.counts() == (1, 2, 0)

    first_stop = threading.Event()
    outline_started = threading.Event()
    second_waiting = threading.Event()
    runs = []
    original_complete = model.complete
    original_lock = recipe_runner.paid_stage_lock
    original_note_run = pipeline.note_run

    def complete(messages, model_name, effort, **kwargs):
        outline_started.set()
        assert first_stop.wait(60)
        return original_complete(messages, model_name, effort, **kwargs)

    model.complete = complete

    def tracked_lock(kind, folder_path, *, should_stop, wait):
        if wait:
            second_waiting.set()
        return original_lock(kind, folder_path, should_stop=should_stop, wait=wait)

    @contextmanager
    def tracked_note_run(*args, **kwargs):
        with original_note_run(*args, **kwargs) as run:
            runs.append(run)
            yield run

    first_result, second_result = {}, {}

    def first():
        try:
            _generate(folder, reuse=False, should_stop=first_stop.is_set)
        except BaseException as exc:
            first_result["error"] = exc

    def second():
        second_result["value"] = _generate(folder, reuse=False)

    with (
        patched_model(model),
        patch.object(recipe_runner, "paid_stage_lock", tracked_lock),
        patch.object(pipeline, "note_run", tracked_note_run),
    ):
        first_thread = threading.Thread(target=first)
        first_thread.start()
        assert outline_started.wait(60)
        second_thread = threading.Thread(target=second)
        second_thread.start()
        assert second_waiting.wait(60)
        first_stop.set()
        first_thread.join(30)
        second_thread.join(30)

    assert isinstance(first_result.get("error"), GenerationCancelled)
    assert model.counts() == (2, 4, 0)
    assert [run.overlapped for run in runs] == [False, False]
    markdown, _manifest = second_result["value"]
    assert markdown.startswith("# CS1-L1-Search\n\n## Intro")
    assert "## Graphs" in markdown
    assert not (Path(folder) / "note_parts" / "generation.json").exists()
