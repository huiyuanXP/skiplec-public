import json
import shutil
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

import pytest

from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.pending_outputs import pending_outputs, settle_outputs
from app.kernel.recipe_runner import RunOptions
from app.note_generation import generate_note, poml_note_generator
from app.note_generation.chaptered import pipeline, render_check
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered.models import SourceIndex
from app.note_generation.chaptered.render_check import (
    CitationSources,
    check_citations,
    iter_citations,
    load_citation_sources,
    repair_with_ask,
)
from app.shared.agents_bridge import AGENTS_CLI_PATH, AgentBridgeError
from app.shared.path_helper import StorageReadError
from tests.note_generation.test_chaptered_writer import _stopped_clock

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not AGENTS_CLI_PATH.exists(),
    reason="Node render check CLI is not available in this runtime",
)

SOURCES = CitationSources(
    slide_keys=frozenset({"d6bc70c6_001", "d6bc70c6_002"}), frame_secs=frozenset({0, 90}), duration_sec=120
)
BROKEN = "Bad $\\frac{a}{$ formula."
FIXED = "Bad $\\frac{a}{b}$ formula."


class FakeAgent:
    """Stands in for the Node agent: applies scripted edits to the payload's working document."""

    def __init__(self, edits: dict[str, str] | None = None):
        self.edits = edits or {}
        self.payloads: list[dict] = []

    def __call__(self, payload, **_kwargs):
        self.payloads.append(json.loads(json.dumps(payload)))
        document = payload["tool_context"]["document"]
        for block in document["blocks"]:
            if block["id"] in document["editable"] and block["id"] in self.edits:
                block["text"] = self.edits[block["id"]]
        usage = {"input_tokens": 10, "output_tokens": 5, "cache_read_tokens": 2, "cache_write_tokens": 0, "cost": 0.01}
        return {"final_text": "done", "steps": [], "usage": usage, "tool_context": payload["tool_context"]}

    def stream(self, payload, on_event=None, *, timeout, env=None, cancel_event=None):
        return self(payload, timeout=timeout, env=env, cancel_event=cancel_event)


def _run_recipe_repair(
    folder,
    markdown: str,
    *,
    model: str = "m",
    agent_stream=None,
    repair: chaptered_recipe.RepairScope | None = None,
    sources=chaptered_recipe.UNSET,
    deadline_seconds: float | None = None,
    clerk_user_id: str = "",
):
    """Run the note.generate repair step on a prepared markdown body."""
    options = RunOptions(
        model=model,
        effort="medium",
        clerk_user_id=clerk_user_id,
        retry_wait=0,
    )
    inputs = chaptered_recipe.NoteInputs(
        index=SourceIndex(task_folder=str(folder), items=[]),
        texts={},
        aliases={},
        language="",
        repair=repair if repair is not None else chaptered_recipe.RepairScope(snapshots=False),
        sources=sources,
    )
    with (
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(recipe_runner, "run_agent_stream", agent_stream if agent_stream is not None else Mock()),
        pipeline.note_run(str(folder), options) as run,
    ):
        if deadline_seconds is not None:
            run.options = replace(run.options, deadline=recipe_runner.time.monotonic() + deadline_seconds)
        result = run.execute(inputs, given={"merge": markdown})
    return result, run


def test_check_citations_flags_unknown_sources_and_long_runs():
    text = (
        "A *slides-[d6bc70c6_001] B *slides-[d6bc70c6_009] C *frames-[01:30] D *frames-[05:00] "
        "E *slides-[d6bc70c6_001]*slides-[d6bc70c6_002]*frames-[00:00]*slides-[d6bc70c6_001]"
    )

    issues = check_citations(text, SOURCES)

    assert [(issue["kind"], issue["source"]) for issue in issues] == [
        ("invalid_slide", "*slides-[d6bc70c6_009]"),
        ("invalid_frame", "*frames-[05:00]"),
        ("too_many_citations", "*slides-[d6bc70c6_001]*slides-[d6bc70c6_002]*frames-[00:00]*slides-[d6bc70c6_001]"),
    ]


def test_check_citations_resolves_a_replaced_pdf_hash_alias():
    sources = CitationSources(
        slide_keys=frozenset({"bbbb1111_001"}),
        frame_secs=frozenset(),
        slide_aliases={"aaaa0000": "bbbb1111"},
    )

    assert check_citations("A *slides-[aaaa0000_001]", sources) == []
    issues = check_citations("A *slides-[aaaa0000_002]", sources)
    assert [(issue["kind"], issue["source"]) for issue in issues] == [("invalid_slide", "*slides-[aaaa0000_002]")]


@pytest.mark.parametrize(
    ("valid", "invalid", "kind"),
    [
        (
            '<span data-page="1" data-citation="" data-hash="aaaa0000"></span>',
            '<span data-citation data-hash="aaaa0000" data-page="3" data-label="p.3"></span>',
            "invalid_slide",
        ),
        ("*ref-[aaaa0000:page_001]", "*ref-[aaaa0000:page_003]", "invalid_slide"),
        ("![](slides_img/page_001.png)", "![课件](slides_img/page_003.png)", "invalid_slide"),
        ("![截图](frames/frame_101_30.jpg)", "![图 2](frames/frame_101_31.jpg)", "invalid_frame"),
    ],
)
def test_rendered_and_legacy_citations(valid, invalid, kind):
    sources = CitationSources(
        slide_keys=frozenset({"d6bc70c6_001", "page_001"}),
        frame_secs=frozenset({6090}),
        slide_aliases={"aaaa0000": "d6bc70c6"},
    )
    text = f"{valid} 见 {invalid}。"
    issues = check_citations(text, sources)
    assert [(issue["kind"], issue["source"]) for issue in issues] == [(kind, invalid)]
    assert render_check.fallback_block(text, issues) == f"{valid} 见 。"


def test_malformed_frame_seconds_cannot_match_a_different_frame():
    issues = check_citations("*frames-[00:90] ![](frames/frame_00_90.jpg)", SOURCES)
    assert [(issue["kind"], issue["source"]) for issue in issues] == [
        ("invalid_frame", "*frames-[00:90]"),
        ("invalid_frame", "![](frames/frame_00_90.jpg)"),
    ]


def test_timestamps_and_frames_share_recording_end_tolerance():
    sources = CitationSources(frozenset(), frozenset({126, 127}), duration_sec=120)
    text = "> **[02:06] 老师补充** *frames-[02:06] ![帧](frames/frame_02_07.jpg) [02:07] [101:23] [1:02:03]"
    issues = check_citations(text, sources)
    assert [(issue["kind"], issue["source"]) for issue in issues] == [
        ("invalid_frame", "![帧](frames/frame_02_07.jpg)"),
        ("invalid_timestamp", "[02:07]"),
        ("invalid_timestamp", "[101:23]"),
        ("invalid_timestamp", "[1:02:03]"),
    ]
    assert "120" in issues[1]["message"]
    assert render_check.fallback_block(text, issues) == text.replace("![帧](frames/frame_02_07.jpg)", "")


def test_iter_citations_keeps_offsets_and_ignores_examples_and_links():
    text = (
        "~~~md\n[12:34]\n~~~\n\n    [12:34]\n\n"
        "```python\n[12:34]\n\n*slides-[bad]\n```\n"
        "`[12:34]` ``[12:34]`` $[12:34]$ $$\n[12:34]\n$$ "
        r"\([12:34]\) \[[12:34]\] [12:34](https://example.org) "
        "*ref-[d6bc70c6:page_001] ![截图](frames/frame_01_30.jpg) *frames-[00:00] "
        "> **[1:02:03] 老师补充** [101:23] [12:34]"
    )
    citations = list(iter_citations(text))
    assert [c.source for c in citations] == [text[c.start : c.end] for c in citations]
    assert [(c.kind, c.key, c.seconds) for c in citations] == [
        ("slide", "d6bc70c6_001", None),
        ("frame", "01:30", 90),
        ("frame", "00:00", 0),
        ("timestamp", "1:02:03", 3723),
        ("timestamp", "101:23", 6083),
        ("timestamp", "12:34", 754),
    ]


def test_unknown_duration_and_global_page_index_keep_unverifiable_citations():
    sources = CitationSources(SOURCES.slide_keys, SOURCES.frame_secs)
    assert check_citations("![图](slides_img/page_987.png) [12:34]", sources) == []


def test_consecutive_spans_keep_first_three_and_protect_code():
    span = '<span data-citation data-page="1" data-hash="d6bc70c6"></span>'
    run = " ".join([span] * 5)
    text = f"`{run}` 见 {run}。"
    issues = check_citations(text, SOURCES)
    assert [(issue["kind"], issue["source"]) for issue in issues] == [("too_many_citations", run)]
    assert render_check.fallback_block(text, issues) == f"`{run}` 见 {span} {span} {span}。"


@pytest.mark.parametrize(
    ("module", "generate"),
    [
        (generate_note, generate_note.generate_note_from_task),
        (poml_note_generator, poml_note_generator.generate_markdown_note_from_task),
    ],
)
def test_single_note_saves_and_returns_repaired_markdown(tmp_path, monkeypatch, module, generate):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    (tmp_path / "slides_img").mkdir()
    (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps({"d6bc70c6_001": {}}))
    raw = r"\(x\) *slides-[d6bc70c6_001]" + "\n\n" + BROKEN + "*slides-[d6bc70c6_404]"
    expected = '$x$ <span data-citation="" data-hash="d6bc70c6" data-page="1" data-label="p.1"></span>'
    expected += "\n\nBad `\\frac{a}{` formula."
    service = Mock()
    service.generate_response.return_value = {"choices": [{"message": {"content": raw}}]}
    with (
        patch.object(module, "get_chat_service", return_value=service),
        patch.object(recipe_runner, "run_agent_stream") as agent,
        patch.object(render_check, "persist_repair_state") as persist,
        patch("app.notes.note_store.save_note_in_folder") as save,
    ):
        assert generate(str(tmp_path), "m") == expected
    language = {} if module is generate_note else {"language": "中文"}
    save.assert_called_once_with(str(tmp_path), expected, source="generate", file_name="note.md", **language)
    service.generate_response.assert_called_once()
    agent.assert_not_called()
    persist.assert_not_called()
    if module is generate_note:
        assert (tmp_path / "note_with_images.md").read_text() == expected


def test_paid_single_note_survives_source_read_failure_during_repair(tmp_path, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    (tmp_path / "slides_img").mkdir()
    (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps({"d6bc70c6_001": {}}))
    with (
        patch.object(poml_note_generator, "generate_note_with_poml", return_value=r"\(paid\) *slides-[d6bc70c6_001]"),
        patch.object(render_check, "load_citation_sources", side_effect=StorageReadError("unavailable")),
        patch.object(render_check.logger, "warning") as warning,
        patch("app.notes.note_store.save_note_in_folder") as save,
    ):
        note = poml_note_generator.generate_markdown_note_from_task(str(tmp_path), "m")
    assert note == '$paid$ <span data-citation="" data-hash="d6bc70c6" data-page="1" data-label="p.1"></span>'
    save.assert_called_once_with(
        str(tmp_path), note, source="generate", file_name="note.md", language="中文"
    )
    warning.assert_called_once()


def test_repair_emits_current_pdf_hash_in_edited_blocks_and_keeps_untouched_old_citations():
    sources = CitationSources(
        slide_keys=frozenset({"bbbb1111_001"}),
        frame_secs=frozenset(),
        slide_aliases={"aaaa0000": "bbbb1111"},
    )
    old_span = '<span data-citation="" data-hash="aaaa0000" data-page="1" data-label="p.1"></span>'
    markdown = (
        "## Kept\n\nKeep " + old_span + "\n\n"
        "## Repaired\n\nBad $\\frac{a}{$ *slides-[aaaa0000_001] " + old_span + "\n"
    )

    def edit(blocks, pending, _issues):
        for block in blocks:
            if block["id"] in pending:
                block["text"] = block["text"].replace("$\\frac{a}{$", "$\\frac{a}{b}$")
        return False

    repaired, stats = repair_with_ask(markdown, sources, round_fn=edit)

    kept, fixed = repaired.split("## Repaired", 1)
    assert "Keep " + old_span in kept
    assert "aaaa0000" not in fixed
    assert "*slides-[bbbb1111_001]" in fixed
    assert '<span data-citation="" data-hash="bbbb1111" data-page="1" data-label="p.1"></span>' in fixed
    assert stats.repaired_blocks == 1 and stats.issues_after == 0


def test_load_citation_sources_reads_task_json(tmp_path: Path, monkeypatch):
    (tmp_path / "slides_img").mkdir()
    (tmp_path / "frames").mkdir()
    (tmp_path / "slides_img" / "all_pages.json").write_text(json.dumps({"d6bc70c6_001": {}}))
    (tmp_path / "frames" / "all_pages.json").write_text(json.dumps({"frame_00_30": {}, "frame_101_00": {}}))
    (tmp_path / "pdf_manifest.json").write_text(
        json.dumps(
            {
                "d6bc70c6": {
                    "original_name": "new.pdf",
                    "hash_name": "new.pdf",
                    "pages": 1,
                    "aliases": ["aaaa0000"],
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(render_check.UniversalFileHandler, "read_file", lambda path: Path(path).read_text())

    sources = load_citation_sources(str(tmp_path), duration_sec=7000)

    assert sources == CitationSources(
        frozenset({"d6bc70c6_001"}),
        frozenset({30, 6060}),
        7000,
        {"aaaa0000": "d6bc70c6"},
    )


def test_repair_sends_failing_blocks_with_neighbours_and_applies_edits(tmp_path):
    agent = FakeAgent({"b3": FIXED})
    markdown = "# Title\n\nIntro $x$.\n\n" + BROKEN + "\n\nAfter.\n\nFar away.\n"

    result, run = _run_recipe_repair(
        tmp_path, markdown, model="claude-opus-5-5", agent_stream=agent.stream, sources=None
    )

    assert result.markdown == markdown.replace(BROKEN, FIXED)
    document = agent.payloads[0]["tool_context"]["document"]
    assert [block["id"] for block in document["blocks"]] == ["b2", "b3", "b4"]
    assert document["editable"] == ["b3"]
    assert agent.payloads[0]["tools"] == ["render_check", "edit_block"]
    assert result.stats.model_dump() == {
        "issues_before": 1,
        "issues_after": 0,
        "repaired_blocks": 1,
        "repair_rounds": 1,
        "fallback_blocks": 0,
    }
    assert run.usage.input_tokens == 10
    assert run.usage.cost_usd == pytest.approx(10 * 4e-6 + 5 * 20e-6 + 2 * 0.2e-6)  # priced by llm.pricing


def test_unrepaired_blocks_fall_back_after_two_rounds(tmp_path):
    agent = FakeAgent()
    markdown = (
        "Formula $$\\frac{x}{$$ here.\n\n"
        "See *slides-[d6bc70c6_001]*slides-[d6bc70c6_002]*slides-[d6bc70c6_001]*slides-[d6bc70c6_002] and *slides-[d6bc70c6_404].\n\n"
        "```py\nprint(1)\n"
    )

    result, _run = _run_recipe_repair(
        tmp_path,
        markdown,
        agent_stream=agent.stream,
        repair=chaptered_recipe.RepairScope(snapshots=True),
        sources=SOURCES,
    )

    repaired, stats = result.markdown, result.stats
    assert repaired == (
        "Formula `\\frac{x}{` here.\n\n"
        "See *slides-[d6bc70c6_001]*slides-[d6bc70c6_002]*slides-[d6bc70c6_001] and .\n\n"
        "```py\nprint(1)\n```\n"
    )
    assert len(agent.payloads) == 2
    assert stats.issues_before == 4
    assert stats.issues_after == 0
    assert stats.repair_rounds == 2
    assert stats.repaired_blocks == 0
    assert stats.fallback_blocks == 3
    repair_dir = tmp_path / "note_parts" / "repair"
    assert (repair_dir / "round_01.md").exists()
    assert (repair_dir / "round_02.md").exists()
    assert (repair_dir / "final.md").read_text(encoding="utf-8") == repaired
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(str(tmp_path))
    final_artifact = artifact_store.head(workspace, "note.repair", "final")
    assert final_artifact is not None
    assert artifact_store.read_text(final_artifact) == repaired
    assert final_artifact.validation_report["repair_rounds"] == 2
    assert artifact_store.head(workspace, "note.repair", "round_01") is not None
    assert artifact_store.head(workspace, "note.repair", "round_02") is not None


def test_at_most_ten_blocks_go_to_the_agent(tmp_path):
    agent = FakeAgent()
    markdown = "\n\n".join(f"Block {i} $\\frac{{{i}}}{{$" for i in range(12))

    result, _run = _run_recipe_repair(tmp_path, markdown, agent_stream=agent.stream, sources=None)

    assert agent.payloads[0]["tool_context"]["document"]["editable"] == [f"b{i}" for i in range(1, 11)]
    assert result.stats.fallback_blocks == 12
    assert "Block 11 `\\frac{11}{`" in result.markdown


def test_repair_caps_every_render_check_at_the_run_deadline(tmp_path, monkeypatch):
    seen: list[float] = []

    def fake_check(payload, *, timeout=120, node_bin=None):
        seen.append(timeout)
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": "Fine $x$.", "gap": ""}], "issues": []}
        return {"issues": []}

    monkeypatch.setattr(render_check, "run_render_check", fake_check)
    result, _run = _run_recipe_repair(tmp_path, "Fine $x$.", sources=None, deadline_seconds=0.5)

    assert result.markdown == "Fine $x$."
    assert len(seen) >= 3 and all(0 < timeout <= 0.5 for timeout in seen)


def test_repair_keeps_usage_from_a_failed_agent_round(tmp_path, monkeypatch):
    def fake_check(payload, *, timeout=120, node_bin=None):
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": "Bad $\\frac{a}{$", "gap": ""}], "issues": []}
        return {"issues": [{"block_id": "b1", "kind": "katex", "message": "bad", "source": "x"}]}

    def failing_agent(payload, on_event=None, *, timeout, env=None, cancel_event=None):
        usage = {"input_tokens": 10, "output_tokens": 5, "cache_read_tokens": 2, "cache_write_tokens": 0}
        raise AgentBridgeError("Agent CLI failed after model output", {"usage": usage})

    monkeypatch.setattr(render_check, "run_render_check", fake_check)
    _result, run = _run_recipe_repair(tmp_path, "Bad $\\frac{a}{$", agent_stream=failing_agent, sources=None)

    assert (run.usage.input_tokens, run.usage.output_tokens) == (20, 10)


def test_an_agent_round_that_passes_the_deadline_raises_the_deadline_error(tmp_path, monkeypatch):
    budget = 0.5
    timeouts: list[float] = []
    now = _stopped_clock(monkeypatch)

    def fake_check(payload, *, timeout=120, node_bin=None):
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": "Bad $\\frac{a}{$", "gap": ""}], "issues": []}
        return {"issues": [{"block_id": "b1", "kind": "katex", "message": "bad", "source": "x"}]}

    def stalled_agent(payload, on_event=None, *, timeout, env=None, cancel_event=None):
        timeouts.append(timeout)
        now[0] += budget + 0.05
        raise AgentBridgeError("Agent CLI could not finish: timed out")

    monkeypatch.setattr(render_check, "run_render_check", fake_check)
    with pytest.raises(recipe_runner.RunDeadlineExceeded):
        _run_recipe_repair(
            tmp_path,
            "Bad $\\frac{a}{$",
            agent_stream=stalled_agent,
            sources=None,
            deadline_seconds=budget,
        )

    assert len(timeouts) == 1 and 0 < timeouts[0] <= budget


def test_a_refused_repair_round_ends_the_repair_and_falls_back(tmp_path, monkeypatch):
    calls: list[dict] = []

    def fake_check(payload, *, timeout=120, node_bin=None):
        if "markdown" in payload:
            return {"blocks": [{"id": "b1", "text": "Bad $\\frac{a}{$", "gap": ""}], "issues": []}
        return {"issues": [{"block_id": "b1", "kind": "katex", "message": "bad", "source": "$\\frac{a}{$"}]}

    def refused_agent(payload, on_event=None, *, timeout, env=None, cancel_event=None):
        calls.append(payload)
        raise AgentBridgeError("402 Insufficient token balance for this request")

    monkeypatch.setattr(render_check, "run_render_check", fake_check)
    monkeypatch.setattr("app.gateway.billing.negative_balance", lambda _clerk_user_id: -1.0)

    result, _run = _run_recipe_repair(
        tmp_path,
        "Bad $\\frac{a}{$",
        agent_stream=refused_agent,
        sources=None,
        clerk_user_id="clerk_test",
    )

    assert result.markdown == "Bad `\\frac{a}{`"
    assert len(calls) == 1
    assert (result.stats.repair_rounds, result.stats.fallback_blocks) == (0, 1)


def test_leftover_delimiter_fallback_keeps_math_and_code_intact():
    text = "Use \\(x\\) and \\[y\\] with $$\\begin{aligned}a&=1\\\\[2pt]b&=2\\end{aligned}$$ and `\\(code\\)`."

    repaired = render_check.fallback_block(text, [{"kind": "leftover_delimiter", "message": "", "source": "\\("}])

    assert repaired == "Use $x$ and $$y$$ with $$\\begin{aligned}a&=1\\\\[2pt]b&=2\\end{aligned}$$ and `\\(code\\)`."


def test_repair_continues_when_artifact_registration_fails(tmp_path, monkeypatch):
    agent = FakeAgent({"b1": "Fixed."})

    def fail(*_args, **_kwargs):
        raise RuntimeError("artifact store down")

    with monkeypatch.context() as fault:
        fault.setattr(type(get_artifact_store()), "put_text", fail)
        result, _run = _run_recipe_repair(
            tmp_path,
            "Bad *slides-[missing].",
            agent_stream=agent.stream,
            repair=chaptered_recipe.RepairScope(snapshots=True),
        )

    assert result.markdown == "Fixed."
    assert result.stats.repaired_blocks == 1
    assert (tmp_path / "note_parts" / "repair" / "final.md").read_text(encoding="utf-8") == result.markdown
    assert set(pending_outputs(str(tmp_path), "note.repair")) == {"final"}
    settle_outputs(str(tmp_path), "note.repair")
    store = get_artifact_store()
    final = store.head(workspace_for_task_folder(str(tmp_path)), "note.repair", "final")
    assert store.read_text(final) == result.markdown
    assert final.validation_report == result.stats.model_dump()
    assert len(agent.payloads) == 1


@pytest.mark.parametrize("mode", ["generation", "other_generation"])
def test_repair_resumes_checked_blocks(tmp_path, mode):
    body = f"{BROKEN}\n\n{BROKEN}"
    calls = []
    agent = FakeAgent({"b2": "First repair"})

    def interrupt(payload, _on_event, **kwargs):
        calls.append(list(payload["tool_context"]["document"]["editable"]))
        if len(calls) == 2:
            raise RuntimeError("worker lost")
        return agent(payload, **kwargs)

    def execute(resume):
        scope = chaptered_recipe.RepairScope(snapshots=False)
        inputs = chaptered_recipe.NoteInputs(
            index=SourceIndex(task_folder=str(tmp_path), items=[]),
            texts={},
            aliases={},
            language="English",
            repair=scope,
            sources=None,
            reuse=mode == "other_generation",
        )
        inputs.generation = chaptered_recipe.Generation(
            id="other" if resume and mode == "other_generation" else "first",
            task_id=None,
            language="English",
            model="m",
            resumed=resume,
        )
        run = recipe_runner.RecipeRun(chaptered_recipe.RECIPE, str(tmp_path), RunOptions(model="m"))
        return run.execute(inputs, given={"merge": body})

    with (
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(recipe_runner, "run_agent_stream", interrupt),
    ):
        with pytest.raises(RuntimeError, match="worker lost"):
            execute(False)
        agent.edits = {"b1": FIXED, "b2": "Fresh repair"}
        result = execute(True)
    both = ["b1", "b2"]
    fresh = mode == "other_generation"
    assert calls == [both, ["b1"], both if fresh else ["b1"]], calls
    assert result.markdown == FIXED + "\n\n" + ("Fresh repair" if fresh else "First repair")
    assert result.stats.repaired_blocks == 2
    assert result.stats.repair_rounds == (1 if fresh else 2)
    assert result.stats.issues_after == 0
