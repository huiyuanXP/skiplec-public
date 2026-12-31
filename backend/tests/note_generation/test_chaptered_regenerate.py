"""Single-chapter regeneration: chapter resolution, checkpoint update and the section returned to the editor."""

import json
import threading
from contextlib import contextmanager
from dataclasses import replace
from unittest.mock import patch

import pytest

from app.gateway import agent_server
from app.gateway.errors import InsufficientBalanceError
from app.kernel import recipe_runner
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.note_generation.chaptered import pipeline
from app.note_generation.chaptered.models import ChapterResult, Outline
from app.note_generation.chaptered.regenerate import (
    ChapterNotFound,
    ChapterRegenerationFailed,
    OutlineMissing,
    load_outline,
    regenerate_chapter,
    resolve_chapter,
)
from app.shared.agents_bridge import AgentBridgeError
from tests.note_generation.test_chaptered_writer import TEXTS, StreamingFakeAgent, _outline

pytestmark = pytest.mark.usefixtures("chapter_endpoint")


def _chaptered_task(tmp_path, chapters: dict[int, str] | None = None) -> str:
    (tmp_path / "slides_img").mkdir()
    (tmp_path / "slides_img" / "all_pages.json").write_text(
        json.dumps({k: {"detailed_markdown": v} for k, v in TEXTS.items()}), encoding="utf-8"
    )
    parts = tmp_path / "note_parts"
    parts.mkdir()
    (parts / "outline.json").write_text(_outline().model_dump_json(), encoding="utf-8")
    for cid, md in (chapters or {1: "## Intro\n\nold intro", 2: "## Graphs\n\nold graphs"}).items():
        (parts / f"ch_{cid:02d}.md").write_text(md, encoding="utf-8")
        meta = ChapterResult(chapter_id=cid, status="done", chars=len(md), model="m", input_sha256="old")
        (parts / f"ch_{cid:02d}.meta.json").write_text(meta.model_dump_json(), encoding="utf-8")
    (tmp_path / "note.md").write_text("# CS1-L1-Search\n\nuser edited note", encoding="utf-8")
    return str(tmp_path)


def test_load_outline_requires_a_chaptered_note(tmp_path):
    with pytest.raises(OutlineMissing):
        load_outline(str(tmp_path))
    folder = _chaptered_task(tmp_path)
    assert [c.title for c in load_outline(folder).chapters] == ["Intro", "Graphs"]


def test_regenerate_chapter_resolves_the_endpoint_before_the_agent_starts(tmp_path, monkeypatch, chapter_endpoint):
    from app.gateway.errors import EndpointNotConfiguredError

    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    monkeypatch.setattr("app.gateway.endpoints.get_endpoint_config", lambda *_: replace(chapter_endpoint, api_key=""))
    agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nnew graphs"]})
    with patch.object(recipe_runner, "run_agent_stream", agent.stream):
        with pytest.raises(EndpointNotConfiguredError, match="Custom is not configured"):
            regenerate_chapter(folder, outline, outline.chapters[1], "claude-opus-5-5", clerk_user_id="clerk_test")
    assert agent.calls == []


def _agent_call_task_id(env: dict[str, str]) -> str | None:
    server = agent_server._get_server()
    with server.bindings_lock:
        return server.bindings[env["GATEWAY_API_KEY"]].attribution.task_id


def test_regenerate_chapter_attributes_model_calls_to_the_given_task(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nnew graphs"]})
    attributed: list[str | None] = []

    def stream(payload, on_event, **kwargs):
        attributed.append(_agent_call_task_id(kwargs["env"]))
        if "edit_block" in payload.get("tools", []):
            return {
                "final_text": "done",
                "steps": [],
                "usage": {"input_tokens": 10, "output_tokens": 5},
                "tool_context": payload["tool_context"],
            }
        return agent.stream(payload, on_event, **kwargs)

    with patch.object(recipe_runner, "run_agent_stream", stream):
        result = regenerate_chapter(
            folder,
            outline,
            outline.chapters[1],
            "claude-opus-5-5",
            clerk_user_id="clerk_test",
            language="English",
            task_id="t",
        )

    assert result.markdown.startswith("## Graphs\n\nnew graphs")
    assert attributed and set(attributed) == {"t"}


def _outline_of(*titles: str) -> Outline:
    base = _outline()
    chapters = [
        base.chapters[min(i, len(base.chapters) - 1)].model_copy(update={"id": i + 1, "title": title})
        for i, title in enumerate(titles)
    ]
    return base.model_copy(update={"chapters": chapters})


def _note_with(*sections: tuple[str, str]) -> str:
    body = "\n".join(f"## {title}\n\n{text}\n" for title, text in sections)
    return f"# CS1-L1-Search\n\n{body}"


def test_resolve_chapter_rejects_a_new_heading_after_a_chapter_is_demoted(tmp_path):
    folder = _chaptered_task(
        tmp_path,
        {
            1: "## Intro\n\nintro opening words about search algorithms",
            2: "## Graphs\n\ngraph traversal breadth first search frontier",
            3: "## Trees\n\nrooted tree parent child traversal",
        },
    )
    outline = _outline_of("Intro", "Graphs", "Trees")
    markdown = (
        "# CS1-L1-Search\n\n"
        "## Intro\n\nintro opening words about search algorithms\n\n"
        "### Graphs\n\ngraph traversal breadth first search frontier\n\n"
        "## My examples\n\nmy own worked examples with hand drawn sketches\n\n"
        "## Trees\n\nrooted tree parent child traversal\n"
    )

    with pytest.raises(ChapterNotFound):
        resolve_chapter(
            outline, folder, "My examples", 2, ["Intro", "My examples", "Trees"], note_markdown=markdown
        )


def test_resolve_chapter_rejects_a_new_heading_after_a_chapter_is_deleted(tmp_path):
    folder = _chaptered_task(
        tmp_path,
        {
            1: "## Intro\n\nintro opening words about search algorithms",
            2: "## Graphs\n\ngraph traversal breadth first search frontier",
            3: "## Trees\n\nrooted tree parent child traversal",
        },
    )
    outline = _outline_of("Intro", "Graphs", "Trees")
    markdown = _note_with(
        ("Intro", "intro opening words about search algorithms"),
        ("My examples", "my own worked examples with hand drawn sketches"),
        ("Trees", "rooted tree parent child traversal"),
    )

    with pytest.raises(ChapterNotFound):
        resolve_chapter(
            outline, folder, "My examples", 2, ["Intro", "My examples", "Trees"], note_markdown=markdown
        )


def test_resolve_chapter_matches_a_renamed_heading_whose_body_stays(tmp_path):
    folder = _chaptered_task(
        tmp_path,
        {
            1: "## Intro\n\nintro opening words about search algorithms",
            2: (
                "## Graphs\n\n"
                "Breadth first search explores the graph one frontier layer at a time. "
                "The shortest path length is \\(d\\) and the example shows "
                "![](slides_img/graph.png)."
            ),
            3: "## Trees\n\nrooted tree parent child traversal",
        },
    )
    outline = _outline_of("Intro", "Graphs", "Trees")
    markdown = _note_with(
        ("Intro", "intro opening words about search algorithms"),
        (
            "My graphs",
            "Breadth first search explores the graph one frontier layer at a time. "
            "The shortest path lengths are \\(d\\) and the example shows "
            "![graph](slides_img/aaaa0000_004.png).",
        ),
        ("Trees", "rooted tree parent child traversal"),
    )

    chapter = resolve_chapter(
        outline, folder, "My graphs", 2, ["Intro", "My graphs", "Trees"], note_markdown=markdown
    )

    assert chapter.id == 2


def test_resolve_chapter_accepts_a_heading_whose_formula_the_editor_text_omits(tmp_path):
    body = "graph traversal breadth first search frontier"
    folder = _chaptered_task(
        tmp_path, {1: "## Intro\n\nintro opening words about search algorithms", 2: f"## Paths in $K_n$\n\n{body}"}
    )
    markdown = _note_with(("Intro", "intro opening words about search algorithms"), ("Paths in $K_n$", body))

    chapter = resolve_chapter(
        _outline_of("Intro", "Paths in $K_n$"), folder, "Paths in", 2, ["Intro", "Paths in"], note_markdown=markdown
    )

    assert chapter.id == 2


def test_resolve_chapter_rejects_a_request_that_differs_from_the_saved_headings(tmp_path):
    folder = _chaptered_task(
        tmp_path,
        {
            1: "## Intro\n\nintro opening words about search algorithms",
            2: "## Graphs\n\ngraph traversal breadth first search frontier",
            3: "## Trees\n\nrooted tree parent child traversal",
        },
    )
    outline = _outline_of("Intro", "Graphs", "Trees")
    markdown = _note_with(
        ("Intro", "intro opening words about search algorithms"),
        ("Graphs", "graph traversal breadth first search frontier"),
        ("Trees", "rooted tree parent child traversal"),
        ("Extra", "a section the request does not know"),
    )

    with pytest.raises(ChapterNotFound):
        resolve_chapter(
            outline, folder, "Renamed", 2, ["Intro", "Renamed", "Trees"], note_markdown=markdown
        )


def test_resolve_chapter_by_normalized_title_without_headings(tmp_path):
    folder = _chaptered_task(tmp_path, {1: "## Intro\n\na", 2: "## 2. Graph **search**\n\nb"})
    outline = load_outline(folder)

    assert resolve_chapter(outline, folder, "  graphs ", 1).id == 2
    assert resolve_chapter(outline, folder, "2. Graph search", None).id == 2
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Renamed by the user", 1)
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "", None)


def test_resolve_chapter_pairs_a_renamed_heading_with_headings(tmp_path):
    folder = _chaptered_task(tmp_path, {1: "## Intro\n\na", 2: "## 2. Graph **search**\n\nb"})
    outline = load_outline(folder)
    saved = _note_with(("Renamed by the user", "a"), ("2. Graph search", "b"))
    graphs_anchor = _note_with(("Renamed by the user", "a"), ("Graphs", "b"))

    assert resolve_chapter(
        outline, folder, "Renamed by the user", 1, ["Renamed by the user", "2. Graph search"], note_markdown=saved
    ).id == 1
    assert resolve_chapter(
        outline, folder, "Renamed by the user", 1, ["Renamed by the user", "Graphs"], note_markdown=graphs_anchor
    ).id == 1
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Renamed by the user", 1, ["Renamed by the user", "2. Graph search"])
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Renamed by the user", 9, ["Renamed by the user"], note_markdown=saved)


def test_resolve_chapter_requires_index_to_point_at_the_clicked_heading(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)

    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Intro", 2, ["Intro", "Graphs"])
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Intro", 0, ["Intro", "Graphs"])
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Intro", 3, ["Intro", "Graphs"])
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Intro", None, ["Intro", "Graphs"])


@pytest.mark.parametrize(
    ("headings", "clicked"),
    [
        (["Added", "Intro", "Graphs"], 1),
        (["Intro", "Added", "Graphs"], 2),
        (["Intro", "Graphs", "Added"], 3),
    ],
)
def test_resolve_chapter_rejects_a_new_heading(tmp_path, headings, clicked):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)

    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, headings[clicked - 1], clicked, headings)


def test_resolve_chapter_pairs_several_renamed_headings_between_anchors(tmp_path):
    folder = _chaptered_task(tmp_path, {i: f"## H{i}\n\nchapter {i} body" for i in range(1, 5)})
    outline = _outline_of("A", "B", "C", "D")
    headings = ["A", "Bee", "See", "D"]
    saved = _note_with(*[(title, f"chapter {i} body") for i, title in enumerate(headings, 1)])

    assert resolve_chapter(outline, folder, "A", 1, headings, note_markdown=saved).id == 1
    assert resolve_chapter(outline, folder, "Bee", 2, headings, note_markdown=saved).id == 2
    assert resolve_chapter(outline, folder, "See", 3, headings, note_markdown=saved).id == 3
    assert resolve_chapter(outline, folder, "D", 4, headings, note_markdown=saved).id == 4


def test_resolve_chapter_matches_swapped_anchors_by_name(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    headings = ["Graphs", "Intro"]

    assert resolve_chapter(outline, folder, "Graphs", 1, headings).id == 2
    assert resolve_chapter(outline, folder, "Intro", 2, headings).id == 1
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "New", 2, ["Graphs", "New", "Intro"])


def test_resolve_chapter_pairs_duplicate_titles_in_order(tmp_path):
    folder = _chaptered_task(tmp_path, {1: "## Same\n\na", 2: "## Same\n\nb"})
    outline = _outline_of("Same", "Same")
    saved = _note_with(("Same", "a"), ("Same", "b"))

    assert resolve_chapter(outline, folder, "Same", 1, ["Same", "Same"], note_markdown=saved).id == 1
    assert resolve_chapter(outline, folder, "Same", 2, ["Same", "Same"], note_markdown=saved).id == 2
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Same", 2, ["Same", "Same", "Same"], note_markdown=saved)
    with pytest.raises(ChapterNotFound):
        resolve_chapter(outline, folder, "Same", 3, ["Same", "Same", "Same"], note_markdown=saved)


def test_resolve_chapter_ignores_a_trailing_enrichment_heading(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    headings = ["Intro", "Graphs", "Practice questions"]

    assert resolve_chapter(outline, folder, "Intro", 1, headings).id == 1
    assert resolve_chapter(outline, folder, "Graphs", 2, headings).id == 2


def test_resolve_chapter_accepts_a_saved_heading_that_differs_from_the_outline_title(tmp_path):
    folder = _chaptered_task(tmp_path, {1: "## 1. Intro\n\na", 2: "## Graphs\n\nb"})
    outline = load_outline(folder)
    renamed = _note_with(("Renamed", "a"), ("Graphs", "b"))

    assert resolve_chapter(outline, folder, "1. Intro", 1, ["1. Intro", "Graphs"]).id == 1
    assert resolve_chapter(outline, folder, "Renamed", 1, ["Renamed", "Graphs"], note_markdown=renamed).id == 1


def test_resolve_chapter_matches_headings_with_markdown_emphasis(tmp_path):
    folder = _chaptered_task(tmp_path, {1: "## **Intro**\n\na", 2: "## Graphs\n\nb"})
    outline = load_outline(folder)

    assert resolve_chapter(outline, folder, "**Intro**", 1, ["**Intro**", "Graphs"]).id == 1
    assert resolve_chapter(outline, folder, "*Intro*", 1, ["*Intro*", "`Graphs`"]).id == 1


def test_regenerate_streams_the_chapter_updates_its_checkpoint_and_leaves_note_md(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    agent = StreamingFakeAgent(
        {"Graphs": ["## Graphs\n\nnew graphs, see [[ch:1]] \\(x\\) Bad $\\frac{a}{$ formula.\n\nEnd of section."]}
    )
    events: list[dict] = []
    repaired: list[str] = []

    def fake_repair(payload, **kwargs):
        document = payload["tool_context"]["document"]
        repaired.append("".join(block["text"] for block in document["blocks"]))
        for block in document["blocks"]:
            if block["id"] in document["editable"]:
                block["text"] = block["text"].replace("Bad $\\frac{a}{$ formula.", "Bad $\\frac{a}{b}$ formula.")
        return {
            "final_text": "done",
            "steps": [],
            "usage": {"input_tokens": 10, "output_tokens": 5},
            "tool_context": payload["tool_context"],
        }

    def recipe_stream(payload, on_event=None, **kwargs):
        if "edit_block" in payload.get("tools", []):
            return fake_repair(payload, **kwargs)
        return agent.stream(payload, on_event, **kwargs)

    with patch.object(recipe_runner, "run_agent_stream", recipe_stream):
        result = regenerate_chapter(
            folder,
            outline,
            outline.chapters[1],
            "claude-opus-5-5",
            clerk_user_id="clerk_test",
            language="English",
            on_event=events.append,
        )

    assert [e["type"] for e in events][-1] == "chapter_done"
    assert {e["type"] for e in events[:-1]} == {"chapter_text"}
    assert events[-1]["status"] == "done" and events[-1]["chapter_id"] == 2
    assert len(agent.calls) == 1  # reuse=False: the checkpoint is rewritten even when inputs are unchanged
    assert (tmp_path / "note_parts" / "ch_02.md").read_text(encoding="utf-8").startswith("## Graphs\n\nnew graphs")
    meta = ChapterResult.model_validate_json((tmp_path / "note_parts" / "ch_02.meta.json").read_text(encoding="utf-8"))
    assert meta.status == "done" and meta.input_sha256 != "old"
    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"
    assert (tmp_path / "note.md").read_text(encoding="utf-8") == "# CS1-L1-Search\n\nuser edited note"

    # The section is merged against the saved chapters (refs resolve), finalized, then repaired alone.
    assert len(repaired) == 1
    assert "new graphs, see [Intro](#intro)" in repaired[0]
    assert "$x$" in repaired[0] and "Bad $\\frac{a}{$ formula." in repaired[0]
    assert "# CS1-L1-Search" not in repaired[0]
    assert "# CS1-L1-Search" not in result.markdown
    assert result.markdown == (
        "## Graphs\n\nnew graphs, see [Intro](#intro) $x$ Bad $\\frac{a}{b}$ formula.\n\nEnd of section.\n"
    )
    assert result.result.status == "done"
    assert (tmp_path / "note_parts" / "drafts" / "ch_02" / "attempt_01" / "draft.md").read_text(
        encoding="utf-8"
    ).startswith("## Graphs\n\nnew graphs")
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    assert artifact_store.read_text(artifact_store.head(workspace, "note.chapter", "ch_02")).startswith(
        "## Graphs\n\nnew graphs"
    )
    draft_artifact = artifact_store.head(workspace, "note.chapter.draft", "ch_02/attempt_01")
    assert draft_artifact is not None


def test_failed_regeneration_restores_the_previous_checkpoint(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    agent = StreamingFakeAgent({"Intro": [AgentBridgeError("401 Unauthorized")]})

    with patch.object(recipe_runner, "run_agent_stream", agent.stream), pytest.raises(ChapterRegenerationFailed) as failure:
        regenerate_chapter(folder, outline, outline.chapters[0], "m", clerk_user_id="clerk_test", language="中文")

    assert "401" in str(failure.value)
    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"
    meta = json.loads((tmp_path / "note_parts" / "ch_01.meta.json").read_text(encoding="utf-8"))
    assert meta["status"] == "done" and meta["input_sha256"] == "old"
    artifact_store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    restored_head = artifact_store.head(workspace, "note.chapter", "ch_01")
    assert restored_head is not None
    assert artifact_store.read_text(restored_head) == "## Intro\n\nold intro"


def test_refused_regeneration_restores_the_checkpoint_and_raises_the_balance_error(tmp_path, monkeypatch):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    refusal = AgentBridgeError("402 Insufficient token balance for this request")
    agent = StreamingFakeAgent({"Intro": [refusal]})
    monkeypatch.setattr("app.gateway.billing.negative_balance", lambda _clerk_user_id: -1.0)

    with patch.object(recipe_runner, "run_agent_stream", agent.stream), pytest.raises(InsufficientBalanceError):
        regenerate_chapter(folder, outline, outline.chapters[0], "m", clerk_user_id="clerk_test", language="中文")

    assert (tmp_path / "note_parts" / "ch_01.md").read_text(encoding="utf-8") == "## Intro\n\nold intro"


def test_two_concurrent_rewrites_of_one_chapter_pay_once(tmp_path):
    folder = _chaptered_task(tmp_path)
    outline = load_outline(folder)
    agent = StreamingFakeAgent({"Graphs": ["## Graphs\n\nrewritten"] * 2})
    entered = threading.Event()
    release_first = threading.Event()
    second_waiting = threading.Event()
    runs = []
    original_lock = recipe_runner.paid_stage_lock
    original_note_run = pipeline.note_run

    def stream(payload, on_event, **kwargs):
        if not entered.is_set():
            entered.set()
            assert release_first.wait(60)
        return agent.stream(payload, on_event, **kwargs)

    def tracked_lock(kind, folder, *, should_stop, wait):
        if wait:
            second_waiting.set()
        return original_lock(kind, folder, should_stop=should_stop, wait=wait)

    @contextmanager
    def tracked_note_run(*args, **kwargs):
        with original_note_run(*args, **kwargs) as run:
            runs.append(run)
            yield run

    results, errors = {}, {}

    def rewrite(name):
        try:
            results[name] = regenerate_chapter(
                folder, outline, outline.chapters[1], "m", retry_wait=0, clerk_user_id="clerk_test", language="English"
            )
        except BaseException as exc:
            errors[name] = exc

    with (
        patch.object(recipe_runner, "run_agent_stream", stream),
        patch.object(recipe_runner, "paid_stage_lock", tracked_lock),
        patch.object(pipeline, "note_run", tracked_note_run),
    ):
        first = threading.Thread(target=rewrite, args=("first",))
        first.start()
        assert entered.wait(60)
        second = threading.Thread(target=rewrite, args=("second",))
        second.start()
        assert second_waiting.wait(60)
        release_first.set()
        first.join(60)
        second.join(60)

    assert errors == {}
    assert len(agent.calls) == 1
    assert [run.overlapped for run in runs] == [False, True]
    assert results["first"].markdown.strip() == results["second"].markdown.strip() == "## Graphs\n\nrewritten"
    assert (tmp_path / "note_parts" / "ch_02.md").read_text(encoding="utf-8").strip() == "## Graphs\n\nrewritten"
