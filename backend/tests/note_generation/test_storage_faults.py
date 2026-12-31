"""Storage faults in the paid note pipelines.

An input that cannot be read stops the stage before its model call. A paid result that
cannot be saved stops the stage, and the same machine reuses it after recovery.
"""

import asyncio
import json
import shutil
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from botocore.exceptions import ClientError
from sqlmodel import Session, delete

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import celery_tasks, helpers, note_routes, processors
from app.document_parsing.helpers import download_artifacts_from_s3
from app.document_parsing.streaming import SyncStreamingResponse
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, record_json_artifact, workspace_for_task_folder
from app.note_generation import poml_note_generator
from app.note_generation.chaptered import pipeline as pipeline_mod
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered import render_check as render_check_mod
from app.note_generation.chaptered import writer as writer_mod
from app.note_generation.chaptered.models import RenderStats, SourceIndex, Usage
from app.note_generation.chaptered.regenerate import load_outline, regenerate_chapter
from app.note_generation.chaptered.writer import GenerationCancelled
from app.note_generation.enrichment.pipeline import EnrichmentFailed, load_enrich_inputs
from app.note_generation.stepwise import pipeline as step_pipeline
from app.note_generation.stepwise import plan as step_plan
from app.notes import note_store, source_materials_state
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import (
    StorageReadError,
    StorageWriteError,
    UniversalFileHandler,
    build_s3_prefix,
)
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_dir
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation import test_enrichment as enrichment_fixtures
from tests.note_generation.test_chaptered_writer import (
    PADDING_KEYS,
    TEXTS,
    FakeAgent,
    StreamingFakeAgent,
    _index,
    _outline,
    _outline_reply,
)
from tests.note_generation.test_enrichment import ALIGNMENT, NOW, FakeLLM, _task, enrich
from tests.note_generation.test_render_check import FakeAgent as RepairAgent


def _key(folder: Path, relative: str) -> str:
    """The object-key suffix of one file of this task folder."""
    return f"{folder.parent.name}/{folder.name}/{relative}"


def _stored(path: Path) -> str | None:
    """What object storage holds, ignoring this machine's copy."""
    return UniversalFileHandler.read_file(str(path), strict=True)


def _store(path: Path, content: str) -> None:
    """A file that exists only in object storage, as written by another worker."""
    assert UniversalFileHandler.write_file(str(path), content, require_s3_sync=True)
    path.unlink()


@pytest.fixture
def folder(data_tmp_path) -> Path:
    data_tmp_path.mkdir(parents=True, exist_ok=True)
    return data_tmp_path


def _agent() -> FakeAgent:
    return FakeAgent({"Intro": ["## Intro\n\nintro"] * 2, "Graphs": ["## Graphs\n\ngraphs"] * 2})


@contextmanager
def _stub_writer_agent(agent: FakeAgent, *, repair=None):
    """Run streaming chapter and recipe repair calls through the test stubs."""

    def recipe_stream(payload, on_event=None, **kwargs):
        if "edit_block" in payload.get("tools", []):
            assert repair is not None, "unexpected recipe repair call"
            return repair(payload, **kwargs)
        return agent.stream(payload, on_event, **kwargs)

    with (
        patch.object(recipe_runner, "run_agent_stream", recipe_stream),
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
    ):
        yield


def _chapter_calls(agent: FakeAgent) -> list[str]:
    return [
        next(title for title in agent.script if f"## {title}" in call["messages"][0]["content"])
        for call in agent.calls
    ]


def _run_chapters(folder: Path, agent: FakeAgent, outline, model: str):
    index = SourceIndex(task_folder=str(folder), items=_index().items)
    inputs = chaptered_recipe.NoteInputs(
        index=index,
        texts=TEXTS,
        aliases={},
        language="中文",
        reuse=True,
    )
    options = recipe_runner.RunOptions(
        model=model,
        effort="medium",
        endpoint=None,
        clerk_user_id="clerk_test",
        concurrency=1,
        retry_wait=0,
    )
    with pipeline_mod.note_run(str(folder), options) as run:
        try:
            run.execute(inputs, given={"outline": outline}, until="chapters")
        except recipe_runner.StepFailed:
            # Fallback outcomes are recorded as failed steps; their markdown is still saved for the run.
            pass
        results = []
        for chapter, outcome in zip(outline.chapters, run.outcomes["chapters"], strict=True):
            source = writer_mod.canonical_chapter(chapter, {})
            if isinstance(outcome.value, chaptered_recipe.WrittenChapter):
                markdown = outcome.value.markdown
            else:
                markdown = writer_mod.fallback_section(source)
            results.append((markdown, chaptered_recipe.describe(source, outcome, model)))
        return results


def _write_chapters(folder: Path, agent: FakeAgent):
    with _stub_writer_agent(agent):
        return _run_chapters(folder, agent, _outline(), "claude-opus-5-5")


def test_an_unreadable_chapter_checkpoint_stops_every_chapter_call(folder, failing_storage):
    agent = _agent()
    _write_chapters(folder, agent)
    for name in ("ch_01.meta.json", "ch_01.md"):
        (folder / "note_parts" / name).unlink()

    with failing_storage("GetObject", _key(folder, "note_parts/ch_01.meta.json")), pytest.raises(StorageReadError):
        _write_chapters(folder, agent)
    assert len(agent.calls) == 2

    results = _write_chapters(folder, agent)
    assert [markdown for markdown, _ in results] == ["## Intro\n\nintro", "## Graphs\n\ngraphs"]
    assert len(agent.calls) == 2


def test_a_failed_chapter_upload_stops_queued_chapters_and_is_reused_here(folder, failing_storage):
    agent = _agent()

    with failing_storage("PutObject", _key(folder, "note_parts/ch_01.md")), pytest.raises(StorageWriteError):
        _write_chapters(folder, agent)
    assert _chapter_calls(agent) == ["Intro"]

    _write_chapters(folder, agent)
    assert _chapter_calls(agent) == ["Intro", "Graphs"]
    for name in ("ch_01.md", "ch_01.meta.json"):
        assert _stored(folder / "note_parts" / name) is not None


def _pages(extra: str = "") -> str:
    pages = {key: {"detailed_markdown": value + extra} for key, value in TEXTS.items()}
    pages.update({key: {"detailed_markdown": ""} for key in PADDING_KEYS})
    return json.dumps(pages)


def _slide_folder(folder: Path) -> str:
    assert UniversalFileHandler.write_file(str(folder / "slides_img" / "all_pages.json"), _pages(), require_s3_sync=True)
    return str(folder)


def test_outline_generation_needs_readable_sources_and_a_saved_result(folder, failing_storage):
    task_folder = _slide_folder(folder)
    calls: list[int] = []

    def generate(*_args, **_kwargs):
        calls.append(1)
        return _outline_reply(_outline()), Usage(output_tokens=5)

    with patch.object(recipe_runner, "complete", generate):
        with failing_storage("GetObject", _key(folder, "slides_img/all_pages.json")), pytest.raises(StorageReadError):
            pipeline_mod.plan_outline(task_folder, "m")
        assert calls == []

        with failing_storage("PutObject", _key(folder, "note_parts/outline.json")), pytest.raises(StorageWriteError):
            pipeline_mod.plan_outline(task_folder, "m")
        assert calls == [1]

        assert pipeline_mod.plan_outline(task_folder, "m").reused
    assert calls == [1]


def test_pending_write_failure_completes_generation_once(folder, failing_storage):
    task_folder = _slide_folder(folder)
    record_json_artifact(task_folder, "source.slides.pdf", "slides.pdf", {})
    record_json_artifact(task_folder, "slides.page_analysis", "all_pages", TEXTS)
    agent = FakeAgent({"Intro": ["## Intro\n\nBad $\\frac{a}{$ formula."], "Graphs": ["## Graphs\n\nNew graphs"]})
    repair = RepairAgent({"b3": "Fixed formula."})

    with (
        patch.object(
            recipe_runner, "complete", return_value=(_outline_reply(_outline()), Usage())
        ) as outline,
        _stub_writer_agent(agent, repair=repair),
        failing_storage("PutObject", _key(folder, ".artifacts/pending/note.chapter/ch_01.json")),
    ):
        markdown, _ = pipeline_mod.generate_chaptered_note(task_folder, model="m", concurrency=1, retry_wait=0)

    outline.assert_called_once()
    assert _chapter_calls(agent) == ["Intro", "Graphs"]
    assert len(repair.payloads) == 1
    assert "Fixed formula." in markdown and "New graphs" in markdown
    assert (folder / "note.md").read_text(encoding="utf-8") == markdown
    store = get_artifact_store()
    workspace = workspace_for_task_folder(task_folder)
    for kind, key in (("note.source_index", "source_index"), ("note.outline", "outline"), ("note.chapter", "ch_01")):
        head = store.head(workspace, kind, key)
        assert head.producer == "recipe:notegen" and head.params_hash
    assert store.read_text(store.head(workspace, "note.chapter", "ch_01")).startswith("## Intro")
    assert store.read_text(store.head(workspace, "note.repair", "final")) == markdown


def _chaptered_note(folder: Path) -> str:
    _slide_folder(folder)
    _write_chapters(folder, _agent())
    outline = str(folder / "note_parts" / "outline.json")
    assert UniversalFileHandler.write_file(outline, _outline().model_dump_json(), require_s3_sync=True)
    return str(folder)


def _regenerate(task_folder: str, agent: FakeAgent, *, model="m", repair=None, on_event=None):
    outline = load_outline(task_folder)
    with _stub_writer_agent(agent, repair=repair):
        return regenerate_chapter(task_folder, outline, outline.chapters[1], model, retry_wait=0, on_event=on_event)


def test_chapter_regeneration_with_unreadable_inputs_calls_no_model(folder, failing_storage):
    task_folder = _chaptered_note(folder)
    agent = _agent()

    with failing_storage("GetObject", _key(folder, "slides_img/all_pages.json")), pytest.raises(StorageReadError):
        _regenerate(task_folder, agent)

    assert agent.calls == []


def test_chapter_regeneration_whose_upload_fails_restores_the_previous_chapter(folder, failing_storage):
    task_folder = _chaptered_note(folder)
    draft = "## Graphs\n\nBad $\\frac{a}{$ formula."
    agent = FakeAgent({"Graphs": [draft, "## Graphs\n\nrewritten again"]})
    repair = RepairAgent({"b2": "rewritten"})
    chapter = folder / "note_parts" / "ch_02.md"
    meta = chapter.with_suffix(".meta.json")
    note = folder / "note.md"
    _store(note, "# Edited note")
    previous = {path: _stored(path) for path in (chapter, meta, note)}

    with failing_storage("PutObject", _key(folder, "note_parts/ch_02.md")), pytest.raises(StorageWriteError):
        _regenerate(task_folder, agent, repair=repair)

    assert len(agent.calls) == 1
    assert chapter.read_text(encoding="utf-8") == "## Graphs\n\ngraphs"
    assert UniversalFileHandler.read_current_file(str(chapter)) == "## Graphs\n\ngraphs"
    assert meta.read_text(encoding="utf-8") == previous[meta]
    assert {path: _stored(path) for path in previous} == previous

    shutil.rmtree(folder)  # the retry lands on a worker without this disk
    events = []
    with patch.object(
        recipe_runner.RecipeRun, "execute", autospec=True, side_effect=recipe_runner.RecipeRun.execute
    ) as execute:
        result = _regenerate(task_folder, agent, repair=repair, on_event=events.append)
    assert _chapter_calls(agent) == ["Graphs"]
    assert len(repair.payloads) == 1
    assert execute.call_args.args[0].usage == Usage()
    assert [event["type"] for event in events] == ["chapter_text", "chapter_done"]
    assert events[0]["text"] == _stored(chapter) == draft
    assert result.markdown.strip() == "## Graphs\n\nrewritten"
    assert json.loads(_stored(meta))["input_sha256"] == result.result.input_sha256
    assert _stored(note) == previous[note]

    _regenerate(task_folder, agent)  # a delivered rewrite is paid again on the next click
    assert _chapter_calls(agent) == ["Graphs", "Graphs"]
    assert _stored(chapter) == "## Graphs\n\nrewritten again"


def _assert_previous_chapter_is_kept(folder: Path, previous: dict[Path, str]) -> None:
    """A later "keep" of this chapter merges the text the user has seen."""
    assert {path: _stored(path) for path in previous} == previous
    assert UniversalFileHandler.write_file(str(folder / "note.md"), "# Lecture\n", require_s3_sync=True)
    context = step_plan.load_regeneration_context(str(folder), "u")
    plan = step_plan.RegeneratePlan.model_validate(
        {"steps": [{"id": step.id, "action": "keep"} for step in context.catalog.steps if step.id != "repair"]
                  + [{"id": "repair", "action": "regenerate"}]}
    )
    def no_issues(payload, timeout_for=None, **kwargs):
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": payload["markdown"], "gap": ""}], "issues": []}
        return {"issues": []}

    with (
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(render_check_mod, "_run_check", side_effect=no_issues),
    ):
        result = step_pipeline.run_stepwise_regeneration(
            context, plan, model="m", username="u", clerk_user_id=None, task_id="t", on_event=lambda _event: None
        )
    assert "## Graphs\n\ngraphs" in result.markdown
    assert "unseen" not in result.markdown


@pytest.mark.usefixtures("configured_platform_provider")
def test_a_disconnect_terminates_the_repair_agent_and_keeps_the_previous_chapter(folder):
    task_folder = _chaptered_note(folder)
    previous = {path: _stored(path) for path in (folder / "note_parts").glob("ch_02.*")}
    agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nunseen Bad $\\frac{a}{$ formula."]})
    started, terminated = threading.Event(), threading.Event()
    cancel_events: list[threading.Event] = []
    workers: list[threading.Thread] = []
    task_ids: list[str] = []

    def repair(payload, *, cancel_event=None, **_kwargs):
        workers.append(threading.current_thread())
        cancel_events.append(cancel_event)
        started.set()
        assert cancel_event is not None and cancel_event.wait(60), "the repair agent was never cancelled"
        terminated.set()
        raise AgentBridgeError("Agent run was cancelled")

    async def receive():
        assert await asyncio.to_thread(started.wait, 60)
        return {"type": "http.disconnect"}

    async def send(_message):
        pass

    async def serve():
        response = note_routes.regenerate_note_chapter(
            task_folder="t",
            chapter_title="Graphs",
            chapter_index=None,
            headings="",
            model="gpt-6-luna",
            language="中文",
            provider="builtin",
            current_user=SimpleNamespace(
                username="u", clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, effective_role="admin"
            ),
        )
        task_ids.append(response.headers["X-Task-Id"])
        await response({"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}}, receive, send)

    with (
        _stub_writer_agent(agent, repair=repair),
        patch.object(note_routes, "resolve_task_folder_or_raise", return_value=task_folder),
        patch.object(note_routes, "validate_user_model_access"),
        patch.object(note_routes, "resolve_endpoint_for_dispatch", return_value="builtin"),
        patch.object(note_routes, "check_negative_balance"),
    ):
        asyncio.run(serve())
        workers[0].join(60)

    try:
        assert task_manager.get_task(task_ids[0]).status == TaskStatus.CANCELLED
    finally:
        with Session(engine) as session:
            session.exec(delete(TaskJob).where(TaskJob.id == task_ids[0]))
            session.commit()
    assert terminated.is_set()
    assert [event.is_set() for event in cancel_events] == [True]
    assert not workers[0].is_alive()
    assert len(agent.calls) == 1
    _assert_previous_chapter_is_kept(folder, previous)


def test_a_cancelled_regeneration_never_touches_a_later_one(folder):
    """The editor allows a retry at once, while the cancelled run is still repairing."""
    task_folder = _chaptered_note(folder)
    chapter = folder / "note_parts" / "ch_02.md"
    original = _stored(chapter)
    meta = chapter.with_suffix(".meta.json")
    original_meta = _stored(meta)
    note = folder / "note.md"
    _store(note, "# Edited note")
    agent = FakeAgent({"Graphs": ["## Graphs\n\nfirst", "## Graphs\n\nsecond"]})
    outline = load_outline(task_folder)
    repairing, release_repair = threading.Event(), threading.Event()
    resumed, release_retry = threading.Event(), threading.Event()
    cancelled = threading.Event()
    errors: dict[str, BaseException] = {}

    def repair(markdown, *_args, **_kwargs):
        repairing.set()
        assert release_repair.wait(60)
        return markdown, RenderStats()

    def on_retry(event):
        if event["type"] == "chapter_done":
            resumed.set()
            assert release_retry.wait(60)

    def run(name, should_cancel):
        try:
            regenerate_chapter(
                task_folder, outline, outline.chapters[1], "m", retry_wait=0, should_cancel=should_cancel,
                on_event=on_retry if name == "second" else None,
            )
        except BaseException as exc:
            errors[name] = exc

    with _stub_writer_agent(agent), patch.object(chaptered_recipe, "repair_with_ask", side_effect=repair) as repairs:
        first = threading.Thread(target=run, args=("first", cancelled.is_set))
        first.start()
        assert repairing.wait(60)
        cancelled.set()
        second = threading.Thread(target=run, args=("second", None))
        second.start()
        release_repair.set()
        first.join(60)
        assert resumed.wait(60)
        assert _stored(chapter) == original and _stored(meta) == original_meta
        assert _stored(note) == "# Edited note"
        release_retry.set()
        second.join(60)

    assert isinstance(errors.pop("first"), GenerationCancelled)
    assert not errors
    repairs.assert_called_once()
    assert _chapter_calls(agent) == ["Graphs"]
    assert _stored(chapter) == "## Graphs\n\nfirst"
    assert _stored(note) == "# Edited note"


def test_a_disconnect_is_reported_while_the_stream_is_still_blocked():
    """``close()`` waits for the running ``next()``; the cancel signal must not."""
    blocked, reported = threading.Event(), threading.Event()
    seen: list[bool] = []

    def stream():
        blocked.set()
        seen.append(reported.wait(60))
        yield "data: late\n\n"

    async def receive():
        assert await asyncio.to_thread(blocked.wait, 60)
        return {"type": "http.disconnect"}

    async def send(_message):
        pass

    response = SyncStreamingResponse(stream(), on_disconnect=reported.set)
    asyncio.run(response({"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}}, receive, send))

    assert seen == [True]


def _enrich(task_folder: str, fake: FakeLLM, saved: list[str], *, model: str = "m"):
    with patch.object(recipe_runner, "complete", fake):
        return enrich(
            task_folder,
            "EX1001-L2.md",
            model,
            inputs=load_enrich_inputs(task_folder),
            save_note=saved.append,
            job_id="j",
            now=NOW,
            concurrency=1,
        )


@pytest.mark.parametrize("unreadable", ["transcription.vtt", "note_parts/enrich/align.json"])
def test_enrichment_with_unreadable_inputs_calls_no_model(folder, failing_storage, unreadable):
    task_folder = _task(folder)
    for name in ("transcription.vtt", "EX1001-L2.md", "slides_img/all_pages.json"):
        assert UniversalFileHandler.upload_file(str(folder / name))
    fake = FakeLLM(ALIGNMENT)

    with failing_storage("GetObject", _key(folder, unreadable)):
        if unreadable == "transcription.vtt":
            (folder / unreadable).unlink()
        with pytest.raises((StorageReadError, EnrichmentFailed)):
            _enrich(task_folder, fake, [])

    assert fake.calls == []


def test_an_unreadable_note_body_raises_before_enrichment_starts(failing_storage):
    username = f"fault{uuid.uuid4().hex[:8]}"
    task_folder = Path(get_user_app_dir(username, "tasks")) / "t1"
    task_folder.mkdir(parents=True)
    try:
        note_store.save_note(username, "t1", "# Lecture\n\nbody", source="edit")
        with failing_storage("GetObject", f"{username}/tasks/t1/note.md"), pytest.raises(ClientError):
            note_store.read_current_note(username, "t1")
        assert note_store.read_current_note(username, "t1").content == "# Lecture\n\nbody"
    finally:
        shutil.rmtree(task_folder, ignore_errors=True)


def test_enrichment_whose_upload_fails_stops_and_reuses_the_paid_reply(folder, failing_storage):
    task_folder = _task(folder)
    first, saved = FakeLLM(ALIGNMENT), []

    with failing_storage("PutObject", _key(folder, "note_parts/enrich/ch_01.md")):
        with pytest.raises(EnrichmentFailed):
            _enrich(task_folder, first, saved)

    assert len(first.calls) == 2 and first.calls[0] == "align"
    assert saved == []
    second = FakeLLM(ALIGNMENT)
    _enrich(task_folder, second, saved)
    assert not set(second.calls) & set(first.calls)
    assert len(saved) == 1


@pytest.mark.parametrize(
    "unreadable", ["transcription.vtt", "slides_img/all_pages.json", "frames/all_pages.json"]
)
def test_single_note_generation_with_an_unreadable_source_calls_no_model(folder, failing_storage, unreadable):
    for name, content in {
        "transcription.vtt": "WEBVTT\n\n00:00.000 --> 00:02.000\nhello\n",
        "slides_img/all_pages.json": "{}",
        "frames/all_pages.json": "{}",
    }.items():
        _store(folder / name, content)
    operation = "HeadObject" if unreadable == "transcription.vtt" else "GetObject"

    with patch.object(poml_note_generator, "get_chat_service") as service:
        with failing_storage(operation, _key(folder, unreadable)), pytest.raises(StorageReadError):
            poml_note_generator.generate_markdown_note_from_task(str(folder), "m")

    service.assert_not_called()


@pytest.mark.parametrize("operation", ["ListObjectsV2", "GetObject"])
def test_a_partial_artifact_download_is_an_error(folder, tmp_path, failing_storage, operation):
    _store(folder / "slides_img" / "all_pages.json", "{}")
    prefix = UniversalFileHandler._get_s3_key_from_path(str(folder))
    suffix = f"{prefix}/" if operation == "ListObjectsV2" else "all_pages.json"

    with failing_storage(operation, suffix), pytest.raises(StorageReadError):
        download_artifacts_from_s3({"prefix": prefix}, str(tmp_path))


@pytest.fixture
def note_worker(authenticated_client_with_user, monkeypatch):
    """A chaptered note task on a worker that has none of the parsed materials on disk."""
    _, username = authenticated_client_with_user
    name = f"26-12-23-{uuid.uuid4().hex[:8]}"
    work_dir = Path(get_user_app_dir(username, "tasks")) / name
    pages = work_dir / "slides_img" / "all_pages.json"
    pages.parent.mkdir(parents=True)
    _store(pages, _pages())
    shutil.rmtree(work_dir)

    storage = {"bucket": S3Service().bucket_name, "prefix": f"{build_s3_prefix(username, name)}/"}
    ids = {
        kind: task_manager.create_task(
            task_type=kind, model="m", original_filename="x", clerk_user_id=f"clerk_{username}", short_id=name
        ).id
        for kind in (TaskType.SLIDES, TaskType.RECORDING, TaskType.NOTE_GENERATION)
    }
    for kind in (TaskType.SLIDES, TaskType.RECORDING):
        task_manager.update_task_status(ids[kind], TaskStatus.COMPLETED, result={"storage": storage})

    monkeypatch.setattr(helpers, "get_user_id_by_username", lambda _name: f"clerk_{username}")
    monkeypatch.setattr(
        processors.gpt_handler, "get_endpoint_config", lambda *_a: SimpleNamespace(endpoint_id="builtin")
    )
    monkeypatch.setattr(recipe_runner, "complete", lambda *_a, **_k: (_outline_reply(_outline()), Usage()))

    def deliver():
        asyncio.run(
            processors.generate_note_task(
                ids[TaskType.SLIDES],
                ids[TaskType.RECORDING],
                name,
                "m",
                username,
                note_task_id=ids[TaskType.NOTE_GENERATION],
                mode="chaptered",
            )
        )

    return SimpleNamespace(
        deliver=deliver,
        work_dir=work_dir,
        status=lambda: task_manager.get_task(ids[TaskType.NOTE_GENERATION]).status,
    )


def test_a_note_task_whose_note_upload_fails_is_not_completed_and_pays_no_chapter_again(
    note_worker, failing_storage
):
    agent = _agent()

    with _stub_writer_agent(agent):
        with failing_storage("PutObject", f"{note_worker.work_dir.name}/note.md"), pytest.raises(RuntimeError):
            note_worker.deliver()
        assert note_worker.status() != TaskStatus.COMPLETED
        shutil.rmtree(note_worker.work_dir, ignore_errors=True)
        note_worker.deliver()

    assert sorted(_chapter_calls(agent)) == ["Graphs", "Intro"]
    assert note_worker.status() == TaskStatus.COMPLETED
    assert not note_worker.work_dir.exists()  # a successful run drops the folder it downloaded


# --- a half-uploaded pair over an older checkpoint ----------------------------------------------


def _rewrite_chapters(folder: Path, agent: FakeAgent, model: str):
    with _stub_writer_agent(agent):
        return _run_chapters(folder, agent, _outline(), model)


def _versions(tag: str) -> FakeAgent:
    return FakeAgent({"Intro": [f"## Intro\n\n{tag}"] * 2, "Graphs": [f"## Graphs\n\n{tag}"] * 2})


def test_a_half_uploaded_chapter_over_an_old_one_never_serves_the_old_text(folder, failing_storage):
    _rewrite_chapters(folder, _versions("OLD"), "model-a")
    agent = _versions("NEW")
    with failing_storage("PutObject", _key(folder, "note_parts/ch_01.meta.json")), pytest.raises(StorageWriteError):
        _rewrite_chapters(folder, agent, "model-b")
    shutil.rmtree(folder / "note_parts")  # the retry lands on another worker

    results = _rewrite_chapters(folder, agent, "model-b")

    assert [markdown for markdown, _ in results] == ["## Intro\n\nNEW", "## Graphs\n\nNEW"]
    # Readers that open the chapter file directly see the same text.
    assert _stored(folder / "note_parts" / "ch_01.md") == "## Intro\n\nNEW"
    # Only the uploaded half reached storage, so this worker pays for the chapter again.
    assert _chapter_calls(agent).count("Intro") == 2


@pytest.mark.parametrize("failing_file", ["outline.json", "outline.meta.json"])
def test_a_half_uploaded_outline_over_an_old_one_is_not_reused_as_the_new_one(folder, failing_storage, failing_file):
    titles = iter(["OLD", "NEW", "NEWER"])

    def generate(*_args, **_kwargs):
        outline = _outline().model_copy(update={"lecture_title": next(titles)})
        return _outline_reply(outline), Usage()

    with patch.object(recipe_runner, "complete", generate):
        pipeline_mod.plan_outline(_slide_folder(folder), "model-a")
        with failing_storage("PutObject", _key(folder, f"note_parts/{failing_file}")), pytest.raises(StorageWriteError):
            pipeline_mod.plan_outline(str(folder), "model-b")

        plan = pipeline_mod.plan_outline(str(folder), "model-b")

    assert (plan.outline.lecture_title, plan.reused) == ("NEW", True)
    assert load_outline(str(folder)).lecture_title == "NEW"


class _EditedNoteLLM(FakeLLM):
    """``FakeLLM`` echoing the chapters of an edited note."""

    def __init__(self, note: str):
        super().__init__(ALIGNMENT)
        self.note = note

    def __call__(self, messages, model, effort, **kwargs):
        with patch.object(enrichment_fixtures, "NOTE", self.note):
            return super().__call__(messages, model, effort, **kwargs)


def test_a_half_uploaded_enrichment_over_an_old_one_keeps_the_user_edit(folder, failing_storage):
    task_folder = _task(folder)
    for name in ("transcription.vtt", "EX1001-L2.md", "slides_img/all_pages.json"):
        assert UniversalFileHandler.upload_file(str(folder / name))
    _enrich(task_folder, FakeLLM(ALIGNMENT), [])
    edited = enrichment_fixtures.NOTE.replace("memoryless.", "memoryless. USER-EDIT")
    assert edited != enrichment_fixtures.NOTE
    assert UniversalFileHandler.write_file(str(folder / "EX1001-L2.md"), edited, require_s3_sync=True)

    saved: list[str] = []
    with failing_storage("PutObject", _key(folder, "note_parts/enrich/ch_01.md")), pytest.raises(EnrichmentFailed):
        _enrich(task_folder, _EditedNoteLLM(edited), saved)
    retry = _EditedNoteLLM(edited)
    _enrich(task_folder, retry, saved)

    assert "USER-EDIT" in saved[-1]
    assert "align" not in retry.calls


def test_a_checkpoint_with_crlf_text_is_reused_from_local_disk(folder, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    body_path, meta_path = str(folder / "part.md"), str(folder / "part.meta.json")
    UniversalFileHandler.write_checkpoints(
        UniversalFileHandler.checkpoint_pair(body_path, "## A\r\n\r\ntext", meta_path, {"input_sha256": "x"})
    )

    assert UniversalFileHandler.load_checkpoint_pair(body_path, meta_path, lambda _b, meta: meta["input_sha256"]) == "x"


def test_damaged_pdf_manifest_stops_chapter_regeneration_before_the_model(folder):
    task_folder = _chaptered_note(folder)
    (folder / "pdf_manifest.json").write_bytes(b"{")
    agent = _agent()

    with pytest.raises(StorageReadError, match="damaged"):
        _regenerate(task_folder, agent)
    assert agent.calls == []


def test_image_only_regeneration_needs_a_readable_manifest(folder, failing_storage):
    _store(folder / "note.md", "# Lecture")
    _store(folder / "slides_img" / "all_pages.json", "{}")
    assert source_materials_state.write_state(str(folder), [])
    _store(folder / "pdf_manifest.json", "{}")
    with failing_storage("GetObject", _key(folder, "pdf_manifest.json")), pytest.raises(StorageReadError):
        step_plan.load_regeneration_context(str(folder), "u")


def test_damaged_pdf_manifest_snapshot_keeps_original_bytes(folder):
    (folder / "pdf_manifest.json").write_bytes(b"\xff")
    snapshot = step_pipeline._snapshot_manifest(str(folder), [])
    assert snapshot.files == {"pdf_manifest.json": b"\xff"}


def test_parse_uploads_leave_note_parts_alone(tmp_path):
    for name in ("slides_img/all_pages.json", "note_parts/ch_01.md"):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("x", encoding="utf-8")
    keys: list[str] = []
    s3 = SimpleNamespace(upload_file=lambda _path, key, **_kwargs: keys.append(key) or True)

    celery_tasks._upload_dir_to_s3(s3, str(tmp_path), "users/u/tasks/t")

    assert keys == ["users/u/tasks/t/slides_img/all_pages.json"]
