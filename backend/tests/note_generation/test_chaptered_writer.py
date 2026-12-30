"""Chapter writers (retry, fallback, checkpoint reuse) and the chaptered pipeline, with the agent bridge mocked."""

import json
import os
import threading
import time
from contextlib import contextmanager
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.gateway.billing import CallAttribution
from app.gateway.errors import EndpointNotConfiguredError
from app.kernel import pending_outputs, recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.chaptered import pipeline as pipeline_mod
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered import writer as writer_mod
from app.note_generation.chaptered.models import (
    Chapter,
    ChapterResult,
    Outline,
    OutlineFallback,
    SourceIndex,
    SourceItem,
    Usage,
)
from app.note_generation.chaptered.pipeline import (
    OutlinePlan,
    generate_chaptered_note,
    resolve_generation_mode,
    save_outline_plan,
)
from app.note_generation.chaptered.regenerate import load_outline_fallback
from app.note_generation.chaptered.source_index import (
    load_source_texts_with_aliases,
    normalize_citation_keys,
)
from app.note_generation.chaptered.writer import prune_chapter_parts
from app.notes.source_materials_state import pdf_hash_aliases
from app.shared.agents_bridge import AgentBridgeError

pytestmark = pytest.mark.usefixtures("chapter_endpoint")

USAGE = {"input_tokens": 100, "output_tokens": 50, "cache_read_tokens": 0, "cache_write_tokens": 1000}


def _index(n: int = 4) -> SourceIndex:
    return SourceIndex(
        task_folder="/unused",
        items=[SourceItem(key=f"aaaa0000_{i:03d}", kind="slide", order=i, title=f"T{i}") for i in range(1, n + 1)],
    )


def _outline(max_chars: int = 2000) -> Outline:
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
                max_chars=max_chars,
            ),
            Chapter(
                id=2,
                title="Graphs",
                summary="s2",
                slide_keys=["aaaa0000_003", "aaaa0000_004"],
                context_keys=["aaaa0000_002"],
                max_chars=max_chars,
            ),
        ],
    )


PADDING_KEYS = [f"aaaa0000_{i:03d}" for i in range(5, 17)]
TEXTS = {
    **{f"aaaa0000_{i:03d}": f"# T{i}\n\npage {i}\n" + "material " * 100 for i in range(1, 5)},
    **{key: "" for key in PADDING_KEYS},
}


def _outline_reply(outline: Outline) -> str:
    draft = {
        "lecture_title": outline.lecture_title,
        "summary": outline.summary,
        "glossary": [],
        "skipped_keys": outline.skipped_keys,
        "chapters": [
            {
                "title": chapter.title,
                "summary": chapter.summary,
                "slide_keys": chapter.slide_keys,
                "time_start": chapter.time_range[0] if chapter.time_range else None,
                "time_end": chapter.time_range[1] if chapter.time_range else None,
                "max_chars": chapter.max_chars,
                "refers_to": chapter.refers_to,
            }
            for chapter in outline.chapters
        ],
    }
    return json.dumps(draft, ensure_ascii=False)


class FakeAgent:
    """Scripted chapter agent: per chapter title, a list of outcomes (exception, or markdown the agent checks)."""

    def __init__(self, script: dict[str, list]):
        self.script = {k: list(v) for k, v in script.items()}
        self.calls: list[dict] = []
        self.envs: list[dict] = []
        self.lock = threading.Lock()

    def __call__(self, payload, *, timeout, env=None):
        with self.lock:
            self.calls.append(payload)
            title = next(t for t in self.script if f"## {t}" in payload["messages"][0]["content"])
            if env is not None:
                self.envs.append(env)
            outcome = self.script[title].pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        with open(payload["tool_context"]["draft_path"], "w", encoding="utf-8") as f:
            f.write(outcome)
        if "turn limit" in outcome:
            steps = [{"kind": "tool", "id": f"c{i}", "tool": "check_length", "status": "error"} for i in range(3)]
            raise AgentBridgeError(
                "Agent exceeded the maximum provider turn limit (12)",
                {"error": "...", "final_text": "", "steps": steps, "usage": USAGE},
            )
        steps = (
            [{"kind": "tool", "id": "c1", "tool": "check_length", "status": "error"}] if "rewritten" in outcome else []
        )
        return {"final_text": "DONE", "steps": steps, "usage": USAGE}

    def stream(self, payload, on_event=None, *, timeout, env=None, cancel_event=None):
        return self(payload, timeout=timeout, env=env)


def _chapter_inputs(folder, index, *, texts, aliases, language, reuse, draft_dir):
    if texts is None:
        texts, loaded = load_source_texts_with_aliases(folder)
        aliases = aliases if aliases is not None else loaded
    elif aliases is None:
        aliases = pdf_hash_aliases(folder)
    return chaptered_recipe.NoteInputs(
        index=index,
        texts=texts,
        aliases=aliases or {},
        language=language,
        reuse=reuse,
        draft_dir=draft_dir,
    )


def _chapter_results(outline, aliases, run, model):
    results = []
    for chapter, outcome in zip(outline.chapters, run.outcomes.get("chapters") or [], strict=True):
        source = writer_mod.canonical_chapter(chapter, aliases)
        if isinstance(outcome.value, chaptered_recipe.WrittenChapter):
            markdown = outcome.value.markdown
        else:
            markdown = normalize_citation_keys(writer_mod.fallback_section(source), aliases)
        results.append((markdown, chaptered_recipe.describe(source, outcome, model)))
    return results


def _execute_chapters(
    folder,
    outline,
    index,
    *,
    model="claude-opus-5-5",
    effort="medium",
    concurrency=4,
    retry_wait=0.0,
    texts=TEXTS,
    aliases=None,
    language="中文",
    reuse=True,
    draft_dir=None,
    deadline=None,
    on_reuse=None,
    clerk_user_id="clerk_test",
    should_stop=None,
):
    inputs = _chapter_inputs(
        str(folder),
        index,
        texts=texts,
        aliases=aliases,
        language=language,
        reuse=reuse,
        draft_dir=draft_dir,
    )
    options = recipe_runner.RunOptions(
        model=model,
        effort=effort,
        endpoint=None,
        clerk_user_id=clerk_user_id,
        concurrency=concurrency,
        retry_wait=retry_wait,
        deadline=deadline,
        should_stop=should_stop or (lambda: False),
    )
    with pipeline_mod.note_run(str(folder), options) as run:
        try:
            run.execute(inputs, given={"outline": outline}, until="chapters")
        except recipe_runner.StepFailed:
            # Fallback outcomes are recorded as failed steps; their markdown is still saved for the run.
            pass
        if on_reuse is not None:
            for chapter, outcome in zip(outline.chapters, run.outcomes["chapters"], strict=True):
                if outcome.reused:
                    on_reuse(chapter.id)
        return _chapter_results(outline, inputs.aliases, run, model)


@contextmanager
def _chapter_stream(stream):
    with (
        patch.object(recipe_runner, "run_agent_stream", stream),
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
    ):
        yield


def _run(tmp_path, agent, outline=None, index=None, **kwargs):
    with _chapter_stream(agent.stream):
        return _execute_chapters(tmp_path, outline or _outline(), index or _index(), **kwargs)


def _one_chapter() -> Outline:
    base = _outline()
    return base.model_copy(update={"chapters": [base.chapters[0]]})


def test_chapters_retry_transient_errors_and_persist_markdown_and_meta(tmp_path):
    agent = FakeAgent(
        {
            "Intro": [AgentBridgeError("429 Too Many Requests"), "## Intro\n\nrewritten intro"],
            "Graphs": [AgentBridgeError("Agent CLI could not finish: timed out"), "", "## Graphs\n\ngraphs"],
        }
    )
    results = _run(tmp_path, agent)

    assert [r.chapter_id for _, r in results] == [1, 2]
    (md1, r1), (md2, r2) = results
    assert (r1.status, r1.attempts, r1.rewrite_rounds) == ("done", 2, 1)
    assert (r2.status, r2.attempts) == ("done", 3)
    assert r1.usage.cost_usd > 0
    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == md1 == "## Intro\n\nrewritten intro"
    meta = ChapterResult.model_validate_json((tmp_path / "note_parts" / "ch_02.meta.json").read_text(encoding="utf-8"))
    assert meta.status == "done" and meta.input_sha256 == r2.input_sha256
    assert agent.calls[0]["tools"] == ["check_length"]
    assert agent.calls[0]["tool_context"]["max_chars"] == 2000
    assert any(
        call["tool_context"]["draft_path"].endswith("note_parts/drafts/ch_01/attempt_01/draft.md")
        for call in agent.calls
    )
    assert all(not os.path.exists(call["tool_context"]["draft_path"]) for call in agent.calls)
    draft_path = tmp_path / "note_parts" / "drafts" / "ch_01" / "attempt_02" / "draft.md"
    assert draft_path.read_text(encoding="utf-8") == md1
    assert (tmp_path / "note_parts" / "drafts" / "ch_01" / "attempt_01" / "draft.md").exists()
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    draft_artifact = artifact_store.head(workspace, "note.chapter.draft", "ch_01/attempt_02")
    assert draft_artifact is not None and draft_artifact.params_hash == r1.input_sha256
    assert artifact_store.read_text(draft_artifact) == md1
    chapter_artifact = artifact_store.head(workspace, "note.chapter", "ch_01")
    assert chapter_artifact is not None and artifact_store.read_text(chapter_artifact) == md1


def test_chapter_falls_back_after_three_failed_attempts_and_on_non_retryable_errors(tmp_path):
    agent = FakeAgent(
        {
            "Intro": ["no heading", "still none", "nope"],
            "Graphs": [AgentBridgeError("401 Unauthorized")],
        }
    )
    (md1, r1), (md2, r2) = _run(tmp_path, agent)

    assert (r1.status, r1.attempts) == ("fallback", 3)
    assert r1.usage.output_tokens == 150  # unusable runs still count
    assert md1.startswith("## Intro\n")
    assert "*slides-[aaaa0000_001]*slides-[aaaa0000_002]" in md1
    assert "retry it individually" in md1
    assert (r2.status, r2.attempts) == ("fallback", 1)
    assert "401" in r2.error
    for attempt in (1, 2, 3):
        assert (tmp_path / "note_parts" / "drafts" / "ch_01" / f"attempt_{attempt:02d}" / "draft.md").exists()
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    assert artifact_store.read_text(artifact_store.head(workspace, "note.chapter", "ch_01")) == md1


def test_turn_limit_keeps_the_last_checked_draft_with_counted_rounds_and_usage(tmp_path):
    agent = FakeAgent({"Intro": ["## Intro\n\nlast draft before the turn limit"], "Graphs": ["## Graphs\n\ng"]})
    (md1, r1), _ = _run(tmp_path, agent)
    assert md1 == "## Intro\n\nlast draft before the turn limit"
    assert (r1.status, r1.attempts, r1.rewrite_rounds) == ("done", 1, 3)
    assert r1.usage.output_tokens == 50


def _slides_task(tmp_path) -> str:
    (tmp_path / "slides_img").mkdir()
    pages = {k: {"detailed_markdown": v} for k, v in TEXTS.items()}
    pages.update({key: {"detailed_markdown": ""} for key in PADDING_KEYS})
    (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps(pages), encoding="utf-8")
    return str(tmp_path)


def test_generated_chapter_cites_current_pdf_hash_after_replacement(tmp_path):
    (tmp_path / "slides_img").mkdir()
    pages = {
        f"bbbb1111_{i:03d}": {"detailed_markdown": f"# New {i}\n\nnew page {i}"}
        for i in range(1, 5)
    }
    (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps(pages), encoding="utf-8")
    (tmp_path / "pdf_manifest.json").write_text(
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
    index = SourceIndex(
        task_folder=str(tmp_path),
        items=[
            SourceItem(key=f"bbbb1111_{i:03d}", kind="slide", order=i - 1, title=f"New {i}", chars=20)
            for i in range(1, 5)
        ],
    )
    agent = FakeAgent(
        {
            "Intro": ["## Intro\n\nnew intro *slides-[aaaa0000_001]"],
            "Graphs": ["## Graphs\n\nnew graphs *slides-[aaaa0000_003]"],
        }
    )

    with _chapter_stream(agent.stream):
        [(intro, _), (graphs, _)] = _execute_chapters(tmp_path, _outline(), index, texts=None)

    assert "*slides-[bbbb1111_001]" in intro and "aaaa0000" not in intro
    assert "*slides-[bbbb1111_003]" in graphs and "aaaa0000" not in graphs
    prompts = [json.dumps(call["messages"], ensure_ascii=False) for call in agent.calls]
    assert all("aaaa0000" not in prompt for prompt in prompts)
    assert any("bbbb1111_001" in prompt for prompt in prompts)
    assert any("bbbb1111_003" in prompt for prompt in prompts)


def test_generate_chaptered_note_writes_note_and_run_manifest(tmp_path):
    _slides_task(tmp_path)
    agent = FakeAgent({"Intro": ["## Intro\n\nintro *slides-[aaaa0000_002]"], "Graphs": ["## Graphs\n\nsee [[ch:1]]"]})
    outline_calls = []

    def fake_outline(messages, model, effort, **kwargs):
        outline_calls.append(model)
        return _outline_reply(_outline()), Usage(output_tokens=10)

    with patch.object(recipe_runner, "complete", fake_outline), patch.object(recipe_runner, "run_agent_stream", agent.stream):
        markdown, manifest = generate_chaptered_note(str(tmp_path), clerk_user_id="clerk_test", retry_wait=0, convert_images=False)
        assert generate_chaptered_note(str(tmp_path), clerk_user_id="clerk_test", retry_wait=0, convert_images=False)[0] == markdown

    assert len(outline_calls) == 1 and len(agent.calls) == 2  # second run reuses outline and chapters
    assert markdown.startswith("# CS1-L1-Search\n\n## Intro")
    assert "see [Intro](#intro)" in markdown
    assert (tmp_path / "note.md").read_text(encoding="utf-8") == markdown
    assert [s.name for s in manifest.stages] == ["outline", "chapters", "merge", "repair"]
    assert manifest.mode == "chaptered" and len(manifest.chapters) == 2
    assert manifest.language == "中文"
    assert (tmp_path / "note_parts" / "run.json").exists()

    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    source_index_artifact = artifact_store.head(workspace, "note.source_index", "source_index")
    outline_artifact = artifact_store.head(workspace, "note.outline", "outline")
    assert source_index_artifact is not None and outline_artifact is not None
    assert outline_artifact.params_hash == source_index_artifact.params_hash
    outline_inputs = {item["kind"] for item in outline_artifact.input_lineage["inputs"]}
    assert {"note.source_index", "slides.page_analysis"} <= outline_inputs
    assert artifact_store.read_text(artifact_store.head(workspace, "note.chapter", "ch_02")) == (
        "## Graphs\n\nsee [[ch:1]]"
    )
    repair_artifact = artifact_store.head(workspace, "note.repair", "final")
    assert repair_artifact is not None

    agent = FakeAgent({"Intro": ["## Intro\n\nEnglish"], "Graphs": ["## Graphs\n\nEnglish"]})
    with patch.object(recipe_runner, "complete", fake_outline), patch.object(recipe_runner, "run_agent_stream", agent.stream):
        generate_chaptered_note(str(tmp_path), clerk_user_id="clerk_test", language="English", retry_wait=0, convert_images=False)
    assert len(outline_calls) == 2 and len(agent.calls) == 2  # a new language is a new outline input


def test_generate_chaptered_note_clears_the_fallback_meta_when_the_user_reviewed_the_outline(tmp_path):
    _slides_task(tmp_path)
    (tmp_path / "note_parts").mkdir(exist_ok=True)
    fallback = OutlineFallback(reason="no_usable_chapters", split_by="pages")
    chaptered_recipe.save_outline(str(tmp_path), _index(), _outline(), "sha-old", fallback)
    agent = FakeAgent({"Intro": ["## Intro\n\nintro"], "Graphs": ["## Graphs\n\ngraphs"]})
    with patch.object(recipe_runner, "run_agent_stream", agent.stream):
        _, manifest = generate_chaptered_note(
            str(tmp_path),
            clerk_user_id="clerk_test",
            retry_wait=0,
            convert_images=False,
            outline=_outline(),
            write_note=False,
        )
    assert load_outline_fallback(str(tmp_path)) is None
    assert "outline: reviewed by the user" in manifest.warnings


def test_save_outline_plan_persists_fallback_metadata_for_a_retried_plan(tmp_path):
    _slides_task(tmp_path)
    fallback = OutlineFallback(reason="invalid_reply", split_by="duration")
    plan = OutlinePlan(
        _index(), TEXTS, _outline(), Usage(), reused=False, fallback=fallback, input_sha256="sha-fallback"
    )
    save_outline_plan(str(tmp_path), plan)
    meta = json.loads((tmp_path / "note_parts" / "outline.meta.json").read_text(encoding="utf-8"))
    assert {key: meta[key] for key in ("input_sha256", "fallback")} == {
        "input_sha256": "sha-fallback",
        "fallback": fallback.model_dump(mode="json"),
    }
    assert meta["content_sha256"]
    assert load_outline_fallback(str(tmp_path)) == fallback


def test_save_outline_writes_metadata_last(tmp_path, monkeypatch):
    _slides_task(tmp_path)

    real_replace = os.replace
    order: list[str] = []

    def track_replace(src, dst):
        if os.path.dirname(dst) == str(tmp_path / "note_parts"):
            order.append(os.path.basename(dst))
        return real_replace(src, dst)

    monkeypatch.setattr(pipeline_mod.os, "replace", track_replace)
    plan = OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False, input_sha256="sha-order")

    save_outline_plan(str(tmp_path), plan)

    assert order == ["source_index.json", "outline.json", "outline.meta.json"]


def test_chapter_endpoint_is_resolved_before_the_outline_or_any_chapter_agent(tmp_path, monkeypatch, chapter_endpoint):
    _slides_task(tmp_path)
    monkeypatch.setattr("app.gateway.endpoints.get_endpoint_config", lambda *_: replace(chapter_endpoint, api_key=""))
    agent = FakeAgent({})
    with (
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
        patch.object(recipe_runner, "complete") as complete,
    ):
        with pytest.raises(EndpointNotConfiguredError) as exc_info:
            generate_chaptered_note(str(tmp_path), clerk_user_id="clerk_test", retry_wait=0, convert_images=False)

    assert "Custom is not configured." in str(exc_info.value)
    complete.assert_not_called()
    assert agent.calls == []


def test_save_outline_requires_the_remote_sync_for_persistent_task_paths(tmp_path, monkeypatch):
    seen = {}

    def record(file_path, content, **kwargs):
        seen[file_path] = kwargs.get("require_s3_sync", False)
        return True

    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: True)
    monkeypatch.setattr(
        pipeline_mod.UniversalFileHandler,
        "_get_s3_key_from_path",
        staticmethod(lambda path: f"users/u/tasks/t/{path}"),
    )
    monkeypatch.setattr(pipeline_mod.UniversalFileHandler, "write_file", staticmethod(record))
    monkeypatch.setattr(chaptered_recipe, "register_outputs", lambda *_: [None, object()])

    save_outline_plan(str(tmp_path), OutlinePlan(_index(), TEXTS, _outline(), Usage(), reused=False))

    assert seen == {
        str(tmp_path / "note_parts" / name): True for name in ("source_index.json", "outline.json", "outline.meta.json")
    }


def test_generate_chaptered_note_fails_when_every_chapter_falls_back(tmp_path):
    _slides_task(tmp_path)
    agent = FakeAgent(
        {"Intro": [AgentBridgeError("401 Unauthorized")], "Graphs": [AgentBridgeError("401 Unauthorized")]}
    )
    fake_outline = lambda *a, **k: (_outline_reply(_outline()), Usage())  # noqa: E731
    with patch.object(recipe_runner, "complete", fake_outline), patch.object(recipe_runner, "run_agent_stream", agent.stream):
        with pytest.raises(RuntimeError, match="401"):
            generate_chaptered_note(str(tmp_path), clerk_user_id="clerk_test", retry_wait=0, convert_images=False)
    assert not (tmp_path / "note.md").exists()


def test_generation_mode_comes_from_request_then_env(monkeypatch):
    monkeypatch.setattr(pipeline_mod.settings, "NOTE_GENERATION_MODE", "chaptered")
    assert resolve_generation_mode(None) == "chaptered"
    assert resolve_generation_mode("single") == "single"
    with pytest.raises(ValueError):
        resolve_generation_mode("parallel")


class StreamingFakeAgent(FakeAgent):
    """``run_agent_stream`` double: sends each outcome's growing drafts as events, then behaves like ``FakeAgent``."""

    def stream(self, payload, on_event, *, timeout, env=None, cancel_event=None):
        if env is not None:
            self.envs.append(env)
        title = next(t for t in self.script if f"## {t}" in payload["messages"][0]["content"])
        outcome = self.script[title][0]
        if isinstance(outcome, str) and outcome:
            for size in (3, len(outcome) // 2, len(outcome)):
                on_event({"event": "draft", "text": outcome[:size]})
        return self(payload, timeout=timeout, env=None)


def _streamed_run(tmp_path, agent: StreamingFakeAgent, **kwargs):
    if not (tmp_path / "slides_img").exists():
        _slides_task(tmp_path)
    events: list[dict] = []
    fake_outline = lambda *a, **k: (_outline_reply(_outline()), Usage())  # noqa: E731
    kwargs.setdefault("clerk_user_id", "clerk_test")
    with (
        patch.object(recipe_runner, "complete", fake_outline),
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
    ):
        markdown, _ = generate_chaptered_note(
            str(tmp_path), retry_wait=0, convert_images=False, on_event=events.append, **kwargs
        )
    return markdown, events


def test_pipeline_streams_outline_chapter_drafts_and_stages_in_order(tmp_path):
    agent = StreamingFakeAgent(
        {"Intro": ["## Intro\n\nintro text"], "Graphs": [AgentBridgeError("401 Unauthorized")]}
    )
    markdown, events = _streamed_run(tmp_path, agent)

    assert events[0] == {
        "type": "outline",
        "lecture_title": "CS1-L1-Search",
        "chapters": [
            {"id": 1, "title": "Intro", "summary": "s1", "max_chars": 2000},
            {"id": 2, "title": "Graphs", "summary": "s2", "max_chars": 2000},
        ],
    }
    assert [e["type"] for e in events[-2:]] == ["stage", "stage"]
    assert [e["stage"] for e in events[-2:]] == ["merge", "repair"]
    for chapter_id in (1, 2):
        mine = [e for e in events if e.get("chapter_id") == chapter_id]
        assert mine[-1]["type"] == "chapter_done"
        assert all(e["type"] == "chapter_text" for e in mine[:-1])
        assert mine[-2]["text"] in markdown or chapter_id == 2
    intro = [e for e in events if e.get("chapter_id") == 1]
    # drafts arrive within the throttle window: the first one, then the final snapshot
    assert [e["text"] for e in intro[:-1]] == ["## ", "## Intro\n\nintro text"]
    assert intro[-2]["chars"] == len("## Intro\n\nintro text")
    assert intro[-1] == {
        "type": "chapter_done", "chapter_id": 1, "status": "done", "chars": 20, "rewrite_rounds": 0
    }
    graphs = [e for e in events if e.get("chapter_id") == 2]
    assert graphs[-1]["status"] == "fallback"
    assert "retry it individually" in graphs[-2]["text"]


def test_pipeline_streams_one_snapshot_for_reused_chapters(tmp_path):
    _streamed_run(tmp_path, StreamingFakeAgent({"Intro": ["## Intro\n\na"], "Graphs": ["## Graphs\n\nb"]}))
    agent = StreamingFakeAgent({})
    _, events = _streamed_run(tmp_path, agent)

    assert agent.calls == []
    assert events[0]["type"] == "outline"
    assert [(e["type"], e["chapter_id"]) for e in events[1:-2]] in (
        [("chapter_text", 1), ("chapter_done", 1), ("chapter_text", 2), ("chapter_done", 2)],
        [("chapter_text", 2), ("chapter_done", 2), ("chapter_text", 1), ("chapter_done", 1)],
    )
    assert events[1]["text"] in ("## Intro\n\na", "## Graphs\n\nb")


def test_chapter_text_skips_replies_that_are_not_chapter_drafts(tmp_path, monkeypatch):
    monkeypatch.setattr(writer_mod, "CHAPTER_TEXT_INTERVAL_S", 0)
    _slides_task(tmp_path)

    class DoneReplyAgent(StreamingFakeAgent):
        def stream(self, payload, on_event, *, timeout, env=None, cancel_event=None):
            for text in ("#", "## In", "## Intro\n\nbody", "DONE"):
                on_event({"event": "draft", "text": text})
            return self(payload, timeout=timeout, env=env)

    agent = DoneReplyAgent({"Intro": ["## Intro\n\nbody"], "Graphs": ["## Graphs\n\ng"]})
    events: list[dict] = []
    with _chapter_stream(agent.stream):
        generate_chaptered_note(
            str(tmp_path),
            clerk_user_id="clerk_test",
            retry_wait=0,
            convert_images=False,
            outline=_outline(),
            on_event=events.append,
        )
    intro = [e["text"] for e in events if e.get("chapter_id") == 1 and e["type"] == "chapter_text"]
    assert intro == ["## In", "## Intro\n\nbody", "## Intro\n\nbody"]


def _stopped_clock(monkeypatch) -> list[float]:
    """Give the recipe runner a clock that only the test advances, so machine load cannot use up a deadline."""
    now = [0.0]
    monkeypatch.setattr(recipe_runner, "time", SimpleNamespace(monotonic=lambda: now[0], time=time.time))
    return now


def test_deadline_caps_the_agent_timeout_and_writes_no_fallback(tmp_path, monkeypatch):
    seen: list[float] = []
    now = _stopped_clock(monkeypatch)

    def stalled_agent(payload, on_event=None, *, timeout, env=None, cancel_event=None):
        seen.append(timeout)
        now[0] += timeout
        raise AgentBridgeError(f"Agent CLI could not finish: timed out after {timeout} seconds")

    with _chapter_stream(stalled_agent):
        with pytest.raises(recipe_runner.RunDeadlineExceeded):
            _execute_chapters(tmp_path, _outline(), _index(), deadline=1.0)
    assert seen and 0 < seen[0] <= 1.0
    assert not (tmp_path / "note_parts" / "ch_01.md").exists()


def test_prune_chapter_parts_keeps_drafts_and_repair_states(tmp_path):
    parts = tmp_path / "note_parts"
    parts.mkdir()
    (parts / "ch_01.md").write_text("keep", encoding="utf-8")
    (parts / "ch_03.md").write_text("drop", encoding="utf-8")
    (parts / "ch_03.meta.json").write_text("{}", encoding="utf-8")
    draft = parts / "drafts" / "ch_03" / "attempt_01" / "draft.md"
    draft.parent.mkdir(parents=True)
    draft.write_text("draft", encoding="utf-8")
    repair = parts / "repair" / "final.md"
    repair.parent.mkdir(parents=True)
    repair.write_text("repair", encoding="utf-8")

    prune_chapter_parts(str(tmp_path), keep=2)

    assert (parts / "ch_01.md").exists()
    assert not (parts / "ch_03.md").exists()
    assert not (parts / "ch_03.meta.json").exists()
    assert draft.read_text(encoding="utf-8") == "draft"
    assert repair.read_text(encoding="utf-8") == "repair"


def test_chapter_draft_dir_reuses_a_paid_chapter_after_note_parts_was_restored(tmp_path):
    draft_dir = str(tmp_path / "note_drafts")
    outline = _one_chapter()
    first_agent = FakeAgent({"Intro": ["## Intro\n\npaid intro"]})
    [(md, first_result)] = _run(
        tmp_path,
        first_agent,
        outline=outline,
        model="m",
        effort="medium",
        language="English",
        draft_dir=draft_dir,
    )
    assert (tmp_path / "note_drafts" / "ch_01.md").read_text(encoding="utf-8") == md
    parts = tmp_path / "note_parts"
    (parts / "ch_01.md").write_text("## Intro\n\nold", encoding="utf-8")
    (parts / "ch_01.meta.json").write_text('{"status": "fallback"}', encoding="utf-8")

    reused: list[int] = []
    second_agent = FakeAgent({})
    [(md2, result2)] = _run(
        tmp_path,
        second_agent,
        outline=outline,
        model="m",
        effort="medium",
        language="English",
        reuse=False,
        on_reuse=reused.append,
        draft_dir=draft_dir,
    )

    assert second_agent.calls == []
    assert md2 == md and result2.input_sha256 == first_result.input_sha256
    assert reused == [1]
    assert (parts / "ch_01.md").read_text(encoding="utf-8") == md
    meta = ChapterResult.model_validate_json((parts / "ch_01.meta.json").read_text(encoding="utf-8"))
    assert meta.status == "done" and meta.input_sha256 == result2.input_sha256
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    assert artifact_store.read_text(artifact_store.head(workspace, "note.chapter", "ch_01")) == md


def test_chapter_draft_is_rewritten_when_the_input_changes(tmp_path):
    draft_dir = tmp_path / "note_drafts"
    outline = _one_chapter()
    first_agent = FakeAgent({"Intro": ["## Intro\n\nm1"]})
    _run(
        tmp_path,
        first_agent,
        outline=outline,
        model="m1",
        effort="medium",
        language="English",
        draft_dir=str(draft_dir),
    )

    second_agent = FakeAgent({"Intro": ["## Intro\n\nm2"]})
    [(md2, result2)] = _run(
        tmp_path,
        second_agent,
        outline=outline,
        model="m2",
        effort="medium",
        language="English",
        draft_dir=str(draft_dir),
    )

    assert len(second_agent.calls) == 1
    assert md2 == "## Intro\n\nm2"
    assert (draft_dir / "ch_01.md").read_text(encoding="utf-8") == md2
    meta = ChapterResult.model_validate_json((draft_dir / "ch_01.meta.json").read_text(encoding="utf-8"))
    assert meta.model == "m2" and meta.input_sha256 == result2.input_sha256


def test_fallback_chapter_does_not_enter_the_chapter_draft_dir(tmp_path):
    draft_dir = tmp_path / "note_drafts"
    agent = FakeAgent({"Intro": [AgentBridgeError("401 Unauthorized")]})
    [(_md, result)] = _run(
        tmp_path,
        agent,
        outline=_one_chapter(),
        model="m",
        effort="medium",
        language="English",
        draft_dir=str(draft_dir),
    )

    assert result.status == "fallback"
    assert not (draft_dir / "ch_01.md").exists()
    assert not (draft_dir / "ch_01.meta.json").exists()


def test_chapter_writer_continues_when_artifact_registration_fails(tmp_path, monkeypatch):
    agent = FakeAgent({"Intro": ["## Intro\n\nbody"], "Graphs": ["## Graphs\n\nbody"]})

    def fail(*_args, **_kwargs):
        raise RuntimeError("artifact store down")

    monkeypatch.setattr(writer_mod, "record_chapter_draft", fail)
    monkeypatch.setattr(type(get_artifact_store()), "put_text", fail)

    results = _run(tmp_path, agent)

    assert [md for md, _ in results][0].startswith("## Intro")
    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8").startswith("## Intro")
    assert json.loads((tmp_path / "note_parts" / "ch_01.meta.json").read_text(encoding="utf-8"))["status"] == "done"
    assert (tmp_path / "note_parts" / "drafts" / "ch_01" / "attempt_01" / "draft.md").exists()
    assert set(pending_outputs.pending_outputs(str(tmp_path), "note.chapter")) == {"ch_01", "ch_02"}


def test_save_chapter_persists_when_lineage_read_fails(tmp_path, monkeypatch):
    def fail(*_args, **_kwargs):
        raise RuntimeError("artifact store down")

    monkeypatch.setattr(pending_outputs, "head_inputs", fail)
    chapter = _outline().chapters[0]
    markdown = "## Intro\n\nbody"
    result = ChapterResult(
        chapter_id=chapter.id, status="done", chars=len(markdown), model="m", input_sha256="sha"
    )

    writer_mod.save_chapter(str(tmp_path), markdown, result, chapter=chapter)

    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == markdown
    meta = ChapterResult.model_validate_json(
        (tmp_path / "note_parts" / "ch_01.meta.json").read_text(encoding="utf-8")
    )
    assert meta.status == "done" and meta.input_sha256 == "sha"
    assert pending_outputs.pending_outputs(str(tmp_path), "note.chapter")["ch_01"].content == markdown


def test_agent_usage_is_recorded_under_the_note_task(tmp_path, monkeypatch):
    seen: list[tuple] = []

    def fake_prepare(clerk_user_id, provider_id, model, *, attribution, **_kwargs):
        return SimpleNamespace(provider_id="cli")

    def fake_agent_env(clerk_user_id, provider_id, *, attribution, **_kwargs):
        seen.append((clerk_user_id, provider_id, attribution))
        return {}

    monkeypatch.setattr("app.gateway.core.prepare_chat", fake_prepare)
    monkeypatch.setattr("app.gateway.agent_server.agent_env", fake_agent_env)
    options = recipe_runner.RunOptions(
        model="m",
        effort="medium",
        endpoint=None,
        clerk_user_id="clerk_test",
        task_id="task-9",
    )
    with pipeline_mod.note_run(str(tmp_path), options) as run:
        run.agent_env()

    assert seen == [("clerk_test", "cli", CallAttribution("note_generation", task_id="task-9"))]
