"""Cheat-sheet use case: scope -> notes -> plan -> one model call -> stored sheet.

The model call is injected so tests can replace the external boundary; the default is the
project's single LLM entry (`gpt_handler`), whose gateway bills the call.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from enum import StrEnum
from typing import Any, Protocol

from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta, new_sheet_id
from app.cheatsheet.planner import AnswerReader, build_plan, load_evidence
from app.cheatsheet.prompt import SourceNote, build_messages
from app.gateway.billing import CallAttribution
from app.kernel.note_source import NoteSource, NoteText, title_of
from app.learning import knowledge_backend
from app.learning.models import KnowledgePoint
from app.learning.service import PointNames
from app.llm.reply import reply_problem
from app.shared.logger import get_logger

logger = get_logger(__name__)

MAX_NOTE_CHARS = 40_000
MAX_SOURCE_CHARS = 150_000
MAX_OUTPUT_TOKENS = 16_000
PURPOSE = "cheatsheet_generation"
PLUGIN_ID = "cheatsheet"

_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_FENCE = re.compile(r"\A\s*```(?:markdown|md)?[ \t]*\n(.*)\n```\s*\Z", re.DOTALL)


class ScopeType(StrEnum):
    NOTE = "note"
    COURSE = "course"


@dataclass(frozen=True)
class Scope:
    type: ScopeType
    id: str


class ScopeNotFoundError(LookupError):
    """The user has no such note or course."""


class EmptyScopeError(ValueError):
    """The scope holds no note text to write from."""


class GenerationError(RuntimeError):
    """The model did not return a sheet."""


class KnowledgeReader(AnswerReader, Protocol):
    def list_points(self, clerk_user_id: str) -> list[KnowledgePoint]: ...


@dataclass(frozen=True)
class ModelReply:
    text: str
    total_tokens: int


CallModel = Callable[[str, str, str, list[dict[str, str]], CallAttribution], ModelReply]
# Reports a named step and a percentage, e.g. ``("writing", 40)``.
Progress = Callable[[str, int], None]
# Receives the finished sheet before it is written, so a task can keep the paid reply.
BeforeSave = Callable[[SheetMeta, str], None]


def call_model(
    clerk_user_id: str,
    provider: str,
    model: str,
    messages: list[dict[str, str]],
    attribution: CallAttribution,
) -> ModelReply:
    """One chat completion through the project's LLM entry; provider errors become `GenerationError`."""
    from app.gateway.errors import AgentProviderError, GatewayNotFoundError
    from app.llm.endpoint_config_service import EndpointNotFoundError
    from app.llm.gpt_handler import gpt_handler

    try:
        response: dict[str, Any] = gpt_handler.generate_response(
            clerk_user_id=clerk_user_id,
            provider_id=provider,
            messages=messages,  # type: ignore[arg-type]
            model=model,
            attribution=attribution,
            max_tokens=MAX_OUTPUT_TOKENS,
            temperature=0.3,
        )
    except (AgentProviderError, EndpointNotFoundError, GatewayNotFoundError):
        raise
    except Exception as exc:
        raise GenerationError(f"The model call failed: {exc}") from exc
    if response.get("error"):
        raise GenerationError(f"The model call failed: {response['error']}")
    problem = reply_problem(response)
    if problem is not None:
        raise GenerationError(f"The model call failed: {problem}")
    choices = response.get("choices") or [{}]
    content = (choices[0].get("message") or {}).get("content")
    if not isinstance(content, str) or not content.strip():
        raise GenerationError("The model returned an empty cheat sheet")
    usage = response.get("usage") or {}
    return ModelReply(content, int(usage.get("total_tokens") or 0))


@dataclass(frozen=True)
class GeneratedSheet:
    meta: SheetMeta
    markdown: str


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _budgeted(notes: Sequence[NoteText]) -> tuple[list[NoteText], bool]:
    """Notes without image references, each cut to MAX_NOTE_CHARS and all to MAX_SOURCE_CHARS."""
    sources: list[NoteText] = []
    remaining = MAX_SOURCE_CHARS
    truncated = False
    for note in notes:
        text = _IMAGE.sub("", note.text).strip()
        if not text:
            continue
        if remaining <= 0:
            truncated = True
            continue
        limit = min(MAX_NOTE_CHARS, remaining)
        if len(text) > limit:
            text, truncated = text[:limit], True
        remaining -= len(text)
        sources.append(replace(note, text=text))
    return sources, truncated


def _unfenced(markdown: str) -> str:
    match = _FENCE.match(markdown)
    return (match.group(1) if match else markdown).strip()


class CheatSheetService:
    def __init__(
        self,
        *,
        knowledge: KnowledgeReader,
        notes: NoteSource,
        artifacts: SheetArtifacts,
        model_call: CallModel = call_model,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._knowledge = knowledge
        self._notes = notes
        self._artifacts = artifacts
        self._model_call = model_call
        self._clock = clock

    def _scope_notes(self, scope: Scope) -> tuple[str, list[NoteText]]:
        if scope.type is ScopeType.NOTE:
            note = self._notes.note(scope.id)
            if note is None:
                raise ScopeNotFoundError(scope.id)
            return note.title, [note]
        course = self._notes.course(scope.id)
        if course is None:
            raise ScopeNotFoundError(scope.id)
        return course.name, course.notes

    def check_scope(self, scope: Scope) -> None:
        """Fail fast, before any task exists, when the scope is not the user's or has nothing to write from.

        A note is read here (one file). A course is only looked up; a course whose notes
        hold no text is reported by `generate`.
        """
        if scope.type is ScopeType.COURSE:
            if not self._notes.has_course(scope.id):
                raise ScopeNotFoundError(scope.id)
            return
        _, notes = self._scope_notes(scope)
        if not _budgeted(notes)[0]:
            raise EmptyScopeError("The scope has no note text to write a cheat sheet from")

    def generate(
        self,
        clerk_user_id: str,
        scope: Scope,
        *,
        model: str,
        provider: str,
        task_id: str | None = None,
        sheet_id: str | None = None,
        on_progress: Progress | None = None,
        before_save: BeforeSave | None = None,
    ) -> GeneratedSheet:
        report = on_progress or (lambda step, pct: None)
        report("reading_notes", 5)
        scope_title, notes = self._scope_notes(scope)
        sources, truncated = _budgeted(notes)
        if not sources:
            raise EmptyScopeError("The scope has no note text to write a cheat sheet from")

        report("planning", 15)
        points = self._points_in(clerk_user_id, sources)
        plan = build_plan(load_evidence(self._knowledge, clerk_user_id, points), self._clock())
        messages = build_messages(plan, [SourceNote(note.title, note.text) for note in sources], scope_title)

        report("writing", 30)
        attribution = CallAttribution(PURPOSE, plugin=PLUGIN_ID, task_id=task_id)
        reply = self._model_call(clerk_user_id, provider, model, messages, attribution)
        markdown = _unfenced(reply.text)
        if not markdown:
            raise GenerationError("The model returned an empty cheat sheet")
        report("saving", 90)
        now = self._clock()
        meta = SheetMeta(
            id=sheet_id or new_sheet_id(now),
            scope_type=scope.type.value,
            scope_id=scope.id,
            title=title_of(markdown) or f"{scope_title} cheat sheet",
            model=model,
            created_at=now.isoformat(),
            total_tokens=reply.total_tokens,
            note_count=len(sources),
            point_count=len(plan.points),
            omitted_points=plan.omitted,
            personalized=bool(plan.points),
            sources_truncated=truncated,
        )
        if before_save is not None:
            before_save(meta, markdown)
        self._artifacts.save(meta, markdown)
        logger.info(
            "Cheat sheet generated",
            extra={
                "event_domain": "cheatsheet",
                "event_action": "generate",
                "event_outcome": "success",
                "fields": {"scope": scope.type.value, "points": len(plan.points), "model": model},
            },
        )
        return GeneratedSheet(meta, markdown)

    def _points_in(self, clerk_user_id: str, sources: Sequence[NoteText]) -> list[KnowledgePoint]:
        """The user's knowledge points whose term appears in the notes, found without a model."""
        points = self._knowledge.list_points(clerk_user_id)
        names = PointNames(points, knowledge_backend.get_suggestion_store().meanings(clerk_user_id))
        present = {hit.key for source in sources for hit in names.find(source.task_id, source.text)}
        return [point for point in points if point.id in present]

    def list_sheets(self, scope: Scope | None = None) -> list[SheetMeta]:
        sheets = self._artifacts.recent()
        if scope is None:
            return sheets
        return [s for s in sheets if s.scope_type == scope.type.value and s.scope_id == scope.id]

    def get_sheet(self, sheet_id: str) -> tuple[SheetMeta, str] | None:
        return self._artifacts.get(sheet_id)
