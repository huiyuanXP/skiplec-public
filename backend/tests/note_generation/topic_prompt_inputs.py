"""Fixed inputs for the six note prompts and their rendering as readable text.

``fixtures/prompts_without_topic/<name>.txt`` holds each prompt as rendered for a note without a topic;
``test_note_topic.py`` compares them byte for byte. A deliberate wording change updates the fixture.
"""

import json

from app.note_generation.chaptered.models import (
    Chapter,
    GlossaryTerm,
    Outline,
    SourceIndex,
    SourceItem,
    TranscriptSegment,
)
from app.note_generation.chaptered.outline import build_outline_messages
from app.note_generation.chaptered.writer import build_chapter_messages
from app.note_generation.poml_templates import generate_html_note_prompt_poml, generate_note_prompt_poml
from app.note_generation.prompts import generate_note_prompt

NOTE_ARGS = (
    "CS1 lecture 1",
    "00:00 - search starts\n00:30 - graphs",
    '{"aaaa0000_001": "# Intro"}',
    '{"frame_00_10": "board"}',
)
TEXTS = {"aaaa0000_001": "# Intro", "aaaa0000_002": "# Graphs", "frame_00_10": "board"}


def _index() -> SourceIndex:
    return SourceIndex(
        task_folder="/unused",
        items=[
            SourceItem(key="aaaa0000_001", kind="slide", order=1, title="Intro"),
            SourceItem(key="aaaa0000_002", kind="slide", order=2, title="Graphs"),
            SourceItem(key="frame_00_10", kind="frame", order=1, title="board"),
        ],
        transcript=[TranscriptSegment(start=0, end=10, text="search starts")],
        duration_sec=60,
    )


def _chapter_args() -> tuple[Outline, Chapter, dict]:
    chapters = [
        Chapter(id=1, title="Intro", summary="s1", slide_keys=["aaaa0000_001"], max_chars=2000),
        Chapter(id=2, title="Graphs", summary="s2", slide_keys=["aaaa0000_002"], max_chars=2000, refers_to=[1]),
        Chapter(id=3, title="Wrap", summary="s3", max_chars=2000),
    ]
    outline = Outline(
        lecture_title="CS1-L1-Search",
        summary="search",
        chapters=chapters,
        glossary=[GlossaryTerm(term="graph", definition="vertices and edges", first_chapter=2)],
    )
    chapter_slice = {
        "slides": {"aaaa0000_002": "# Graphs"},
        "context": {"aaaa0000_001": "# Intro"},
        "frames": {"frame_00_10": "board"},
        "transcript": _index().transcript,
    }
    return outline, chapters[1], chapter_slice


def _as_text(rendered: str | list | dict) -> str:
    if isinstance(rendered, str):
        return rendered
    params = {"messages": rendered} if isinstance(rendered, list) else dict(rendered)
    blocks = [f"=== {message['role']} ===\n{message['content']}" for message in params.pop("messages")]
    if params:
        blocks.append(f"=== params ===\n{json.dumps(params, ensure_ascii=False, sort_keys=True)}")
    return "\n".join(blocks)


PROMPTS = {
    "outline": lambda **kw: build_outline_messages(_index(), TEXTS, "中文", "lecture.pdf", **kw),
    "outline_agent": lambda **kw: build_outline_messages(
        _index(), TEXTS, "中文", "lecture.pdf", data_marked=True, **kw
    ),
    "generate_chapter": lambda **kw: build_chapter_messages(*_chapter_args(), "中文", **kw),
    "generate_note": lambda **kw: generate_note_prompt_poml(*NOTE_ARGS, "中文", **kw),
    "generate_html_note": lambda **kw: generate_html_note_prompt_poml(*NOTE_ARGS, "中文", **kw),
    "text_note": lambda **kw: generate_note_prompt(*NOTE_ARGS, **kw),
}


def render(name: str, **topic_kwargs) -> str:
    return _as_text(PROMPTS[name](**topic_kwargs))
