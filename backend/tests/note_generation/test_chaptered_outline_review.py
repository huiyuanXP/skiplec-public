"""Outline review in the pipeline: plan the outline alone, then generate from the reviewed outline."""

import time
from unittest.mock import patch

import pytest

from app.kernel import recipe_runner
from app.note_generation.chaptered.models import Outline, Usage
from app.note_generation.chaptered.outline import normalize_edited_outline
from app.note_generation.chaptered.pipeline import generate_chaptered_note, plan_outline
from app.note_generation.chaptered.source_index import build_source_index
from tests.note_generation.test_chaptered_writer import (
    FakeAgent,
    _outline,
    _outline_reply,
    _slides_task,
)

pytestmark = pytest.mark.usefixtures("chapter_endpoint")


def _edited_outline(task_folder: str) -> Outline:
    """The model's outline after the user renames chapter 1, merges nothing and drags 'Graphs' to the top."""
    original = _outline()
    edited = original.model_copy(
        update={
            "lecture_title": "My lecture",
            "chapters": [
                original.chapters[1].model_copy(update={"title": "Graphs first"}),
                original.chapters[0].model_copy(update={"title": "Intro renamed"}),
            ],
        }
    )
    return normalize_edited_outline(edited, build_source_index(task_folder))


def test_plan_outline_saves_the_proposed_outline_without_writing_chapters(tmp_path):
    _slides_task(tmp_path)
    agent = FakeAgent({})
    outline = _outline()
    outline.chapters[1].refers_to = [1]
    reply = f"```json\n{_outline_reply(outline)}\n```"

    with (
        patch.object(recipe_runner, "complete", return_value=(reply, Usage(output_tokens=10))) as complete,
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
    ):
        plan = plan_outline(str(tmp_path), reuse=False, deadline=time.monotonic() + 60)

    complete.assert_called_once()
    assert 0 < complete.call_args.kwargs["timeout"] <= 60
    assert plan.outline.lecture_title == "CS1-L1-Search"
    assert [c.refers_to for c in plan.outline.chapters] == [[], [1]]
    assert [c.title for c in plan.outline.chapters] == ["Intro", "Graphs"]
    assert plan.usage.output_tokens == 10
    assert agent.calls == []
    saved = Outline.model_validate_json((tmp_path / "note_parts" / "outline.json").read_text(encoding="utf-8"))
    assert saved == plan.outline
    assert (tmp_path / "note_parts" / "source_index.json").exists()
    assert not (tmp_path / "note.md").exists()


def test_generation_from_a_reviewed_outline_writes_the_edited_chapters_in_the_edited_order(tmp_path):
    _slides_task(tmp_path)
    outline = _edited_outline(str(tmp_path))
    agent = FakeAgent({"Graphs first": ["## Graphs first\n\nbody g"], "Intro renamed": ["## Intro renamed\n\nbody i"]})
    outline_calls = []

    def fake_outline(*a, **k):
        outline_calls.append(1)
        return _outline_reply(_outline()), Usage()

    with patch.object(recipe_runner, "complete", fake_outline), patch.object(recipe_runner, "run_agent_stream", agent.stream):
        markdown, manifest = generate_chaptered_note(
            str(tmp_path),
            clerk_user_id="clerk_test",
            retry_wait=0,
            convert_images=False,
            reuse=False,
            outline=outline,
        )

    assert outline_calls == []
    assert markdown.index("## Graphs first") < markdown.index("## Intro renamed")
    assert markdown.startswith("# My lecture")
    parts = tmp_path / "note_parts"
    assert (parts / "ch_01.md").read_text(encoding="utf-8").startswith("## Graphs first")
    assert (parts / "ch_02.md").read_text(encoding="utf-8").startswith("## Intro renamed")
    assert [c.title for c in Outline.model_validate_json((parts / "outline.json").read_text(encoding="utf-8")).chapters] == [
        "Graphs first",
        "Intro renamed",
    ]
    assert [s.name for s in manifest.stages] == ["outline", "chapters", "merge", "repair"]
