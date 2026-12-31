"""Retelling: the question and the reference come from stored content, the model judges, the
server stores the result and records it as evidence on the learner's knowledge points.

No lock or database transaction is held while the model answers.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ValidationError

from app.auth.dependencies import CurrentUser
from app.kernel.artifacts import FileArtifactError, OpContext, write_context
from app.learning.grading import Verdict
from app.learning.model_call import ModelChoice, ModelReplyError, call_model
from app.learning.models import ErrorCause, QuestionType
from app.learning.service import AnswerInput, DuplicateQuestionError, KnowledgeService, PointNotFoundError
from app.notes.share_helpers import find_note_file_metadata
from app.notes.trash import ensure_live_note
from app.shared.logger import get_logger
from app.vibe_study import retell_judge
from app.vibe_study.artifacts import VibeArtifacts, locked_retells
from app.vibe_study.branches import note_text, open_tree, owned_point
from app.vibe_study.schemas import (
    MAX_RETELL_ENTRIES,
    BranchNode,
    CardAnswer,
    Diagram,
    ExplanationTarget,
    PointBranchTarget,
    RecordingKind,
    RetellEntry,
    RetellMode,
    RetellRecording,
    RetellRequest,
    RetellResult,
    RetellTarget,
    RetellVerdict,
    Step,
    snapshot_explanation,
)

logger = get_logger(__name__)

# Stored lengths in code points: the question and the answer key of a knowledge answer, and the
# reference of a saved retelling.
ANSWER_FIELD_CHARS = 2000
REFERENCE_CHARS = 20_000
MAX_RECORD_POINTS = 3

# The same sentences the interface shows (`frontend/public/locales`). The question fingerprint of
# a knowledge answer covers the stem, so the two stay identical.
_STEMS = {
    "en": {
        "explanation": 'Retell in your own words the idea of the note "{title}".',
        "branch": 'Explain "{anchor}" (part of {term}) in your own words.',
        "self_test": "Explain “{term}” in your own words and give an example.",
    },
    "zh": {
        "explanation": "用你自己的话复述笔记《{title}》的核心思路。",
        "branch": "用你自己的话讲讲“{anchor}”（{term}的一部分）。",
        "self_test": "请用自己的话解释「{term}」，并举一个例子。",
    },
}


@dataclass(frozen=True)
class Subject:
    """The stored content a retelling is about."""

    reference: str
    diagram: Diagram | None
    # The note's title, or the point's term for a branch of its tree.
    title: str
    # The selection a branch card hangs on and what this reply answered; None for an explanation.
    anchor: str | None = None
    asked: str | None = None
    point_id: str | None = None

    @property
    def match_text(self) -> str:
        """What knowledge points are matched against: a branch's selected text names its concept even if the answer does not."""
        return self.reference if self.anchor is None else f"{self.anchor}\n{self.reference}"

    def stem(self, mode: RetellMode, language: str) -> str:
        stems = _STEMS[language]
        if self.anchor is None:
            return stems["explanation"].format(title=self.title)
        if mode == "self-test":
            return stems["self_test"].format(term=self.anchor)
        return stems["branch"].format(anchor=self.asked, term=self.title or self.anchor)


def reference_of(summary: str, steps: Sequence[Step]) -> str:
    """An explanation as one text: the rule and, for a whiteboard, its page sentences.

    `referenceOf` in `frontend/agents/vibeStudy/prompt.ts` builds the same text.
    """
    pages = (
        f"{number}. {step.term + ' · ' if step.term else ''}{step.say}" for number, step in enumerate(steps, 1)
    )
    return "\n".join([summary, *pages])


def stored_entries(artifacts: VibeArtifacts, task_id: str) -> list[RetellEntry]:
    """The note's saved retellings, newest first."""
    stored = artifacts.read_retells(task_id)
    if stored is None:
        return []
    raw = stored.get("entries", [])
    if not isinstance(raw, list):
        raise FileArtifactError("Invalid stored retellings")
    try:
        return [RetellEntry.model_validate(entry) for entry in raw]
    except ValidationError as exc:
        raise FileArtifactError("Invalid stored retellings") from exc


def _read_history(artifacts: VibeArtifacts, task_id: str) -> list[RetellEntry]:
    try:
        return stored_entries(artifacts, task_id)
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _note_title(username: str, task_id: str) -> str:
    """The title the note list shows: the file name without its extension."""
    note_text(username, task_id)
    metadata = find_note_file_metadata(username, task_id)
    if metadata is None:
        raise HTTPException(status_code=404, detail="Note not found")
    return os.path.splitext(metadata[0])[0] or task_id


def _explanation_version(document: dict[str, Any] | None, created_at: str) -> dict[str, Any] | None:
    """The current or previous explanation written at `created_at`."""
    for candidate in (document, document.get("previous") if document else None):
        if isinstance(candidate, dict):
            snapshot = snapshot_explanation(candidate)
            if snapshot is not None and snapshot["created_at"] == created_at:
                return snapshot
    return None


def _find_reply(nodes: list[BranchNode], reply_id: str) -> tuple[BranchNode, CardAnswer, str] | None:
    """The card, the reply and what the reply answered."""
    for card in nodes:
        if card.id == reply_id:
            return card, card, card.question or card.anchor_text
    for card in nodes:
        for turn in card.follow_ups:
            if turn.id == reply_id:
                return card, turn, turn.question
    return None


def resolve_subject(
    user: CurrentUser,
    artifacts: VibeArtifacts,
    service: KnowledgeService,
    task_id: str,
    target: RetellTarget,
) -> Subject | None:
    """The target's stored content, or None when it was replaced or removed.

    A note or knowledge point the user does not have answers 404.
    """
    title = _note_title(user.username, task_id)
    if isinstance(target, ExplanationTarget):
        try:
            document = artifacts.read_explanation(task_id)
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        version = _explanation_version(document, target.created_at)
        if version is None:
            return None
        diagram = Diagram.model_validate(version["diagram"]) if version["diagram"] else None
        steps = [Step.model_validate(step) for step in version["steps"]]
        return Subject(reference_of(version["summary"], steps), diagram, title)

    point_id = None
    if isinstance(target, PointBranchTarget):
        point = owned_point(user.clerk_user_id, service, target.point_id)
        point_id, title = point.id, point.term
    with open_tree(
        user.username, user.clerk_user_id, "point" if point_id else "note", point_id or task_id
    ) as tree:
        found = _find_reply(tree.visible, target.reply_id)
    if found is None:
        return None
    card, reply, asked = found
    return Subject(reply.answer, reply.diagram, title, anchor=card.anchor_text, asked=asked, point_id=point_id)


def list_entries(
    user: CurrentUser,
    artifacts: VibeArtifacts,
    service: KnowledgeService,
    task_id: str,
    mode: RetellMode | None,
    target: RetellTarget | None,
) -> list[RetellEntry]:
    """Saved retellings, newest first; with a target, those judged against its current text."""
    note_text(user.username, task_id)
    entries = _read_history(artifacts, task_id)
    if mode is not None:
        entries = [entry for entry in entries if entry.mode == mode]
    if target is None:
        return entries
    subject = resolve_subject(user, artifacts, service, task_id, target)
    if subject is None:
        return []
    reference = subject.reference[:REFERENCE_CHARS]
    return [entry for entry in entries if entry.reference == reference]


def _judge(user: CurrentUser, subject: Subject, stem: str, request: RetellRequest, task_id: str) -> RetellVerdict:
    messages = retell_judge.build_messages(
        reference=subject.reference,
        retelling=request.retelling,
        diagram=subject.diagram,
        question=stem if request.mode == "self-test" else None,
    )
    try:
        reply = call_model(
            ModelChoice(user.clerk_user_id, request.provider or "", request.model),
            messages,
            purpose="vibe_study",
            plugin="vibe-study",
            max_tokens=retell_judge.MAX_OUTPUT_TOKENS,
            task_id=task_id,
        )
        return retell_judge.parse_judgement(reply, retelling=request.retelling)
    except ModelReplyError as exc:
        raise HTTPException(
            status_code=502, detail={"code": "judgement_unusable", "message": str(exc)}
        ) from exc


def _save(user: CurrentUser, artifacts: VibeArtifacts, task_id: str, entry: RetellEntry) -> None:
    with locked_retells(user.username, task_id):
        # The note may have been trashed or purged while the model answered.
        ensure_live_note(user.clerk_user_id, task_id)
        note_text(user.username, task_id)
        entries = [entry, *_read_history(artifacts, task_id)][:MAX_RETELL_ENTRIES]
        try:
            artifacts.write_retells(task_id, {"version": 1, "entries": [item.model_dump() for item in entries]})
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc


def _matching_points(clerk_user_id: str, service: KnowledgeService, text: str, task_id: str) -> list[str]:
    """The points named in the text, those needing attention first."""
    matches = service.match_text(clerk_user_id, text, task_id).matches
    ordered = sorted(matches, key=lambda match: not match.view.needs_attention)
    return [match.view.point.id for match in ordered[:MAX_RECORD_POINTS]]


def _log_record_failure() -> None:
    logger.exception(
        "Retelling evidence was not recorded",
        extra={"event_domain": "vibe_study", "event_action": "record_retell", "event_outcome": "failure"},
    )


def _record(
    clerk_user_id: str,
    service: KnowledgeService,
    task_id: str,
    subject: Subject,
    entry: RetellEntry,
) -> RetellRecording:
    """Record the verdict as an open answer. The entry is already saved, so a failure is reported, not raised."""
    verdict = entry.verdict
    answer = AnswerInput(
        question_type=QuestionType.OPEN,
        stem=entry.stem,
        expected_answer=subject.reference[:ANSWER_FIELD_CHARS],
        user_answer=entry.retelling,
        verdict=Verdict(verdict.correct, "model_verdict"),
        error_cause=ErrorCause(verdict.error_cause) if verdict.error_cause else None,
        task_id=task_id,
    )
    try:
        point_ids = (
            [subject.point_id]
            if subject.point_id
            else _matching_points(clerk_user_id, service, subject.match_text, task_id)
        )
    except Exception:
        _log_record_failure()
        return RetellRecording(kind="failed")
    recorded = already = failed = 0
    for target_id in point_ids:
        try:
            service.record_answer(clerk_user_id, target_id, answer)
            recorded += 1
        except DuplicateQuestionError:
            already += 1
        except PointNotFoundError:
            continue  # deleted while the model answered
        except Exception:
            _log_record_failure()
            failed += 1
    kind: RecordingKind = "failed" if failed else "recorded" if recorded else "already" if already else "none"
    return RetellRecording(kind=kind, count=recorded)


def judge_retell(
    user: CurrentUser,
    artifacts: VibeArtifacts,
    service: KnowledgeService,
    task_id: str,
    request: RetellRequest,
) -> RetellResult:
    """Judge one retelling, save it and record it on the learner's knowledge points."""
    subject = resolve_subject(user, artifacts, service, task_id, request.target)
    if subject is None:
        raise HTTPException(status_code=409, detail="The content being retold changed or was removed")
    stem = subject.stem(request.mode, request.language)
    # Check before the billable call. _save reads again under lock to include concurrent submissions.
    _read_history(artifacts, task_id)
    verdict = _judge(user, subject, stem, request, task_id)
    entry = RetellEntry(
        id=uuid4().hex,
        created_at=datetime.now(UTC).isoformat(),
        mode=request.mode,
        retelling=request.retelling,
        stem=stem[:ANSWER_FIELD_CHARS],
        reference=subject.reference[:REFERENCE_CHARS],
        verdict=verdict,
    )
    _save(user, artifacts, task_id, entry)
    # The answers carry the saved retelling's id as their group, so evidence leads back to it.
    with write_context(OpContext("user", user.username, group_id=entry.id)):
        recording = _record(user.clerk_user_id, service, task_id, subject, entry)
    return RetellResult(entry=entry, recording=recording)
