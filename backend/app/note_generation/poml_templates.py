"""
POML template building functions for note generation.

Contains functions that generate POML prompts for
markdown note generation and HTML note generation, as well as
the shared _build_note_context helper.
"""

import os

import poml

from app.shared.logger import get_logger

logger = get_logger(__name__)

POML_PROMPTS_DIR = os.path.join(os.path.dirname(__file__), "poml_prompts")


def get_poml_prompt_path(filename: str) -> str:
    """Get full path to a POML prompt file."""
    return os.path.join(POML_PROMPTS_DIR, filename)


def _build_note_context(
    lecture_name: str | None = None,
    subtitle: str | None = None,
    picture_info: str | None = None,
    frames_picture_info: str | None = None,
    language: str | None = None,
    topic: str | None = None,
) -> dict:
    """Build context dict for note generation POML prompts."""
    context = {
        "lecture_name": lecture_name or "Unknown Lecture",
        "subtitle": subtitle or "",
        "picture_info": picture_info or "",
        "frames_picture_info": frames_picture_info or "",
        "topic": topic or "",
    }
    if language is not None:
        context["language"] = language
    return context


def generate_note_prompt_poml(
    lecture_name: str | None = None,
    subtitle: str | None = None,
    picture_info: str | None = None,
    frames_picture_info: str | None = None,
    language: str | None = "English",
    topic: str | None = None,
) -> dict:
    """Generate POML prompt for markdown note generation. Returns OpenAI-compatible parameters."""
    context = _build_note_context(lecture_name, subtitle, picture_info, frames_picture_info, language, topic)
    return poml.poml(get_poml_prompt_path("generate_note.poml"), context, format="openai_chat")


def generate_html_note_prompt_poml(
    lecture_name: str | None = None,
    subtitle: str | None = None,
    picture_info: str | None = None,
    frames_picture_info: str | None = None,
    language: str | None = "中文",
    topic: str | None = None,
) -> dict:
    """Generate POML prompt for HTML note generation. Returns OpenAI-compatible parameters."""
    logger.debug(
        f"HTML note prompt - lecture: {(lecture_name or '')[:50]}, "
        f"subtitle: {len(subtitle) if subtitle else 0}ch, "
        f"picture_info: {len(picture_info) if picture_info else 0}ch, "
        f"frames_info: {len(frames_picture_info) if frames_picture_info else 0}ch"
    )
    context = _build_note_context(lecture_name, subtitle, picture_info, frames_picture_info, language, topic)
    return poml.poml(get_poml_prompt_path("generate_html_note.poml"), context, format="openai_chat")
