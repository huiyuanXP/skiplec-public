"""Quick Check use cases: write a chapter's questions, read them, answer and reveal them.

A paid model call is serialized by a shared attempt lock keyed by the request: concurrent
requests for one chapter's set or one open answer call the model once, and waiters take the
holder's result or failure. Model calls hold neither the note lock nor a database transaction;
a stored set is written under the note's named lock after the note and the set it replaces
were checked again.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Protocol

from fastapi import HTTPException

from app.cheatsheet.sources import NoteText
from app.gateway.errors import GatewayError
from app.learning import quiz_generation, quiz_judge
from app.learning.chapters import Chapter, chapter_terms, note_chapters
from app.learning.grading import Verdict, grade_closed
from app.learning.model_call import ModelChoice, ModelReplyError, call_model
from app.learning.models import ErrorCause, MatchPoint, QuestionType
from app.learning.progress_merge import note_digest
from app.learning.progress_service import (
    ChapterNotFoundError,
    ChaptersChangedError,
    NoteNotFoundError,
    chapter_meanings,
    shared_quiz_meanings,
)
from app.learning.progress_store import MAX_POINTS_PER_CHAPTER
from app.learning.quiz_generation import (
    DraftQuestion,
    QuizMalformedError,
    QuizUngroundedError,
    parse_quiz,
    prompt_text,
)
from app.learning.quiz_judge import JudgementUnusableError, parse_judgement
from app.learning.quiz_placement import (
    PlacedSet,
    chapter_place,
    current_sets,
    moved_sets,
    place,
    placed_at,
)
from app.learning.quiz_store import (
    ChapterPlace,
    QuestionSettledError,
    QuizQuestion,
    QuizSet,
    QuizStore,
    QuizStoreError,
    Settlement,
)
from app.learning.service import (
    AnswerInput,
    DuplicateQuestionError,
    KnowledgeService,
    PointNames,
    PointNotFoundError,
)
from app.learning.store import KnowledgeStoreError, QuestionClose
from app.notes.note_store import note_lock
from app.persistence.locking import NamedLockTimeout
from app.persistence.shared_attempt import share_attempt
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError

logger = get_logger(__name__)


class QuestionNotFoundError(LookupError):
    """The user has no quiz question with this id."""


class AnswerConflictError(ValueError):
    """The question was closed in a way the request does not repeat."""


class NoteReader(Protocol):
    def note(self, task_id: str) -> NoteText | None:
        """The user's live Markdown note, or None."""
        ...


class PointSource(Protocol):
    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]: ...


@dataclass(frozen=True)
class Learner:
    clerk_user_id: str
    username: str


@dataclass(frozen=True)
class CreatedSet:
    placed: PlacedSet
    # False when the chapter's current set is not the one the caller meant to replace.
    created: bool


@dataclass(frozen=True)
class MasteryChange:
    point_id: str
    term: str
    before: int
    after: int


@dataclass(frozen=True)
class Answered:
    question: QuizQuestion
    mastery: MasteryChange | None = None
    # True when the question restates one already answered correctly, so it is no new evidence.
    restated: bool = False


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


_RESTORED_ERRORS: dict[str, type[BaseException]] = {
    "QuizMalformedError": QuizMalformedError,
    "QuizUngroundedError": QuizUngroundedError,
    "JudgementUnusableError": JudgementUnusableError,
    "NoteNotFoundError": NoteNotFoundError,
    "ChaptersChangedError": ChaptersChangedError,
    "ChapterNotFoundError": ChapterNotFoundError,
    "QuestionNotFoundError": QuestionNotFoundError,
    "AnswerConflictError": AnswerConflictError,
    "QuizStoreError": QuizStoreError,
    "KnowledgeStoreError": KnowledgeStoreError,
    "StorageReadError": StorageReadError,
    "StorageWriteError": StorageWriteError,
    "NamedLockTimeout": NamedLockTimeout,
}


def _describe_failure(exc: BaseException) -> str:
    """A JSON record of the failure, so a waiting request can raise the same error."""
    if isinstance(exc, GatewayError):
        return json.dumps(
            {
                "kind": "gateway",
                "status": exc.status_code,
                "code": exc.code,
                "message": exc.message,
                "call_id": exc.call_id,
                "reached_upstream": exc.reached_upstream,
            }
        )
    name = type(exc).__name__
    return json.dumps(
        {
            "kind": "known" if name in _RESTORED_ERRORS else "unknown",
            "type": name,
            "message": str(exc),
        }
    )


def _restore_failure(text: str) -> BaseException:
    """Rebuild the failure `_describe_failure` recorded; plain text is an interrupted holder."""
    try:
        payload = json.loads(text)
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        return HTTPException(status_code=503, detail=text)
    if payload.get("kind") == "gateway":
        error = GatewayError(
            str(payload.get("message", "")),
            call_id=payload.get("call_id"),
            status_code=int(payload.get("status", 502)),
        )
        error.code = str(payload.get("code", error.code))
        error.reached_upstream = bool(payload.get("reached_upstream", True))
        return error
    message = str(payload.get("message", text))
    error_type = _RESTORED_ERRORS.get(str(payload.get("type")))
    if error_type is None:
        return RuntimeError(message)
    return error_type(message)


class QuizService:
    def __init__(
        self,
        store: QuizStore,
        knowledge: KnowledgeService,
        points: PointSource,
        notes: NoteReader,
        learner: Learner,
        *,
        choose_model: Callable[[], ModelChoice],
        link_progress: Callable[[str], object],
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._store = store
        self._knowledge = knowledge
        self._points = points
        self._notes = notes
        self._learner = learner
        self._user = learner.clerk_user_id
        # The model, with the access checks of note generation; asked only when a call is due.
        self._choose_model = choose_model
        self._link_progress = link_progress
        self._clock = clock

    # --- sets ---

    def current_sets(self, task_id: str) -> list[PlacedSet]:
        """The newest set of each chapter of the note, in chapter order."""
        _, current, renumbered = self._placements(task_id)
        if renumbered:
            self._link(task_id)
        return [current[index] for index in sorted(current)]

    @shared_quiz_meanings()
    def create_set(
        self, task_id: str, chapter_index: int, replaces: str | None, note_digest: str, chapter_count: int
    ) -> CreatedSet:
        """Write a new set for one chapter, unless its current set is not the one named by `replaces`."""
        chapters, current, renumbered = self._placements(task_id, requested=(chapter_index, note_digest, chapter_count))
        if renumbered:
            self._link(task_id)
        named = current.get(chapter_index)
        if named is not None and named.quiz_set.id != replaces:
            return CreatedSet(named, created=False)

        previous = [question.stem for question in named.quiz_set.questions] if named else []
        chapter = chapters[chapter_index]
        origin = chapter_place(chapter, chapters)
        name = "quiz-set:" + json.dumps(
            [self._user, task_id, note_digest, chapter_index, replaces], ensure_ascii=True
        )

        def reuse() -> CreatedSet | None:
            _, now, moved = self._placements(task_id)
            if moved:
                self._link(task_id)
            found = now.get(chapter_index)
            if found is not None and found.quiz_set.id != replaces:
                return CreatedSet(found, created=False)
            for placed in now.values():
                quiz_set = placed.quiz_set
                if (
                    quiz_set.id != replaces
                    and quiz_set.chapter_digest == origin.digest
                    and quiz_set.chapter_title == origin.title
                ):
                    return CreatedSet(placed, created=False)
            return None

        def run() -> CreatedSet:
            written = self._write(task_id, chapter, origin, previous)
            relink = False
            try:
                with note_lock(self._learner.username, task_id):
                    chapters_now, current_now, relink = self._placements(task_id, locked=True)
                    # The note may have changed while the model ran. The new set is followed from the outline it
                    # was written from; the stored sets were just placed by the current one.
                    placement = place([written], chapters_now)[written.id]
                    index = placement.place.index
                    if index is None:
                        raise ChapterNotFoundError(f"{task_id}:{chapter_index}")
                    named_now = current_now.get(index)
                    if named_now is not None and named_now.quiz_set.id != replaces:
                        return CreatedSet(named_now, created=False)
                    written_now = self._store.add_set(self._user, placed_at(written, placement.place))
                    # The new set's score needs the note's chapter structure to land in.
                    relink = True
                    result = CreatedSet(PlacedSet(written_now, index, placement.stale), created=True)
            finally:
                if relink:
                    self._link(task_id)
            return result

        return share_attempt(
            name, name, reuse=reuse, run=run, describe=_describe_failure, restore=_restore_failure
        )

    def _link(self, task_id: str) -> None:
        """Bring the stored chapter structure up to date: scores are read by chapter index.

        Called outside the note's lock. The quiz itself is fine without it, so a failure is logged.
        """
        try:
            self._link_progress(task_id)
        except Exception:
            logger.exception(
                "Reading structure could not be linked for a quiz",
                extra={"event_domain": "learning", "event_action": "quiz_link", "event_outcome": "failure"},
            )

    def _write(self, task_id: str, chapter: Chapter, origin: ChapterPlace, previous_stems: list[str]) -> QuizSet:
        choice = self._choose_model()
        if not prompt_text(chapter.text):
            raise QuizUngroundedError("The chapter has no text to ask about")
        by_id = {point.id: point for point in self._points.list_match_points(self._user)}
        names = PointNames(by_id.values(), chapter_meanings(self._user))
        point_ids = chapter_terms(chapter, names, task_id)[:MAX_POINTS_PER_CHAPTER]
        messages = quiz_generation.build_messages(
            chapter.title, chapter.text, [by_id[pid].term for pid in point_ids], previous_stems
        )
        try:
            reply = call_model(
                choice,
                messages,
                purpose="quiz_generation",
                max_tokens=quiz_generation.MAX_OUTPUT_TOKENS,
                task_id=task_id,
            )
        except ModelReplyError as exc:
            raise QuizMalformedError(str(exc)) from exc
        generated = parse_quiz(reply, chapter.text, point_count=len(point_ids), previous_stems=previous_stems)

        set_id = str(uuid.uuid4())

        def question(position: int, draft: DraftQuestion) -> QuizQuestion:
            return QuizQuestion(
                id=str(uuid.uuid4()),
                set_id=set_id,
                task_id=task_id,
                position=position,
                stage=draft.stage,
                question_type=draft.question_type,
                stem=draft.stem,
                options=draft.options,
                expected_answer=draft.expected_answer,
                decimals=draft.decimals,
                tolerance=None,
                explanation=draft.explanation,
                key_points=draft.key_points,
                source_sentence=draft.source_sentence,
                source_start=draft.source_start,
                source_end=draft.source_end,
                point_id=None if draft.point_number is None else point_ids[draft.point_number - 1],
            )

        return QuizSet(
            id=set_id,
            task_id=task_id,
            chapter_index=origin.index,
            chapter_title=origin.title,
            chapter_digest=origin.digest,
            placed_title=origin.title,
            placed_digest=origin.digest,
            placed_outline=origin.outline,
            example=generated.example,
            dropped=generated.dropped,
            model=choice.model,
            created_at=self._clock(),
            questions=tuple(question(position, draft) for position, draft in enumerate(generated.questions)),
        )

    def _note(self, task_id: str) -> NoteText:
        note = self._notes.note(task_id)
        if note is None:
            raise NoteNotFoundError(task_id)
        return note

    def _placements(
        self, task_id: str, *, requested: tuple[int, str, int] | None = None, locked: bool = False
    ) -> tuple[list[Chapter], dict[int, PlacedSet], bool]:
        """Return the chapters and their current sets from the same placement, and whether any index changed."""
        note = self._note(task_id)
        chapters = note_chapters(note.text, note.title)
        if requested is not None:
            index, digest, count = requested
            if len(chapters) != count or note_digest(note.text) != digest:
                raise ChaptersChangedError(task_id)
            if not 0 <= index < len(chapters):
                raise ChapterNotFoundError(f"{task_id}:{index}")
        sets = self._store.list_sets(self._user, task_id)
        placements = place(sets, chapters)
        if moved := moved_sets(sets, placements):
            if not locked:
                # Either input can change before we acquire the writer's lock.
                with note_lock(self._learner.username, task_id):
                    return self._placements(task_id, requested=requested, locked=True)
            self._store.place_sets(self._user, moved)
        renumbered = any(quiz_set.chapter_index != placements[quiz_set.id].place.index for quiz_set in sets)
        return chapters, current_sets(sets, placements), renumbered

    # --- answers ---

    def answer(self, question_id: str, answer: str) -> Answered:
        """Grade an answer, record it as evidence on the question's point and close the question."""
        question = self._live_question(question_id)
        if question.settlement is not None:
            return self._repeated(question, answer)
        if question.question_type is QuestionType.OPEN and answer.strip():
            return self._answer_open(question, answer)
        return self._answer_closed(question, answer)

    def _answer_open(self, question: QuizQuestion, answer: str) -> Answered:
        name = "quiz-answer:" + json.dumps([self._user, question.id], ensure_ascii=True)
        attempt = json.dumps([name, answer], ensure_ascii=True)
        current: dict[str, QuizQuestion] = {"question": question}

        def reuse() -> Answered | None:
            latest = self._live_question(question.id)
            if latest.settlement is not None:
                return self._repeated(latest, answer)
            current["question"] = latest
            return None

        def run() -> Answered:
            judged = current["question"]
            judgement = self._judge(judged, answer)
            # The note may have gone while the model ran.
            self._note(judged.task_id)
            return self._record_verdict(
                judged,
                answer,
                Verdict(judgement.correct, "model_judgement"),
                reason=None,
                error_cause=judgement.error_cause,
                feedback=judgement.feedback,
            )

        return share_attempt(
            name, attempt, reuse=reuse, run=run, describe=_describe_failure, restore=_restore_failure
        )

    def _answer_closed(self, question: QuizQuestion, answer: str) -> Answered:
        verdict = grade_closed(
            question.question_type,
            answer,
            question.expected_answer,
            decimals=question.decimals,
            tolerance=question.tolerance,
        )
        return self._record_verdict(
            question, answer, verdict, reason=verdict.reason, error_cause=None, feedback=""
        )

    def _record_verdict(
        self,
        question: QuizQuestion,
        answer: str,
        verdict: Verdict,
        *,
        reason: str | None,
        error_cause: ErrorCause | None,
        feedback: str,
    ) -> Answered:
        settlement = Settlement(
            answered_at=self._clock(),
            user_answer=answer,
            correct=verdict.correct,
            reason=reason,
            error_cause=error_cause,
            feedback=feedback,
        )
        evidence = AnswerInput(
            question_type=question.question_type,
            stem=question.stem,
            expected_answer=question.expected_answer,
            user_answer=answer,
            verdict=verdict,
            error_cause=error_cause,
            task_id=question.task_id,
            source_sentence=question.source_sentence,
            source_start=question.source_start,
            source_end=question.source_end,
        )
        return self._record(question, evidence, settlement)

    def _record(self, question: QuizQuestion, evidence: AnswerInput, settlement: Settlement) -> Answered:
        """Record the answer on the question's point as it is now, and close the question.

        The point was read before the model ran; a merge since then moved the question to another
        point, which takes the evidence. Without a live point the question is only settled.
        """
        answer = evidence.user_answer
        while question.point_id is not None:
            try:
                outcome = self._knowledge.record_answer(
                    self._user, question.point_id, evidence, close=QuestionClose(question.id, settlement)
                )
            except DuplicateQuestionError:
                return self._settle(question, settlement, answer, restated=True)
            except QuestionSettledError:
                return self._repeated(self._question(question.id), answer)
            except PointNotFoundError:
                latest = self._question(question.id)
                if latest.settlement is not None:
                    return self._repeated(latest, answer)
                if latest.point_id == question.point_id:
                    break  # The point is in the trash.
                question = latest
                continue
            point = outcome.view.point
            return Answered(
                self._question(question.id),
                MasteryChange(point.id, point.term, outcome.previous_mastery, point.mastery),
            )
        return self._settle(question, settlement, answer)

    def reveal(self, question_id: str) -> QuizQuestion:
        """Show the answer of an open question; it then takes no answer and counts for nothing."""
        question = self._live_question(question_id)
        if question.settlement is None:
            self._store.settle(self._user, question.id, Settlement(revealed_at=self._clock()))
            question = self._question(question.id)
        if question.settlement is None or question.settlement.revealed_at is None:
            raise AnswerConflictError("The question was already answered")
        return question

    def _judge(self, question: QuizQuestion, answer: str) -> quiz_judge.Judgement:
        messages = quiz_judge.build_messages(question.stem, question.expected_answer, question.key_points, answer)
        try:
            reply = call_model(
                self._choose_model(),
                messages,
                purpose="quiz_grading",
                max_tokens=quiz_judge.MAX_OUTPUT_TOKENS,
                task_id=question.task_id,
            )
        except ModelReplyError as exc:
            raise JudgementUnusableError(str(exc)) from exc
        return parse_judgement(reply, key_point_count=len(question.key_points), answer=answer)

    def _question(self, question_id: str) -> QuizQuestion:
        question = self._store.get_question(self._user, question_id)
        if question is None:
            raise QuestionNotFoundError(question_id)
        return question

    def _live_question(self, question_id: str) -> QuizQuestion:
        question = self._question(question_id)
        self._note(question.task_id)
        return question

    def _settle(
        self, question: QuizQuestion, settlement: Settlement, answer: str, *, restated: bool = False
    ) -> Answered:
        """Close a question whose answer is no evidence on a knowledge point."""
        if not self._store.settle(self._user, question.id, settlement):
            return self._repeated(self._question(question.id), answer)
        return Answered(self._question(question.id), restated=restated)

    @staticmethod
    def _repeated(question: QuizQuestion, answer: str) -> Answered:
        """The stored result for the same answer again; anything else conflicts."""
        settlement = question.settlement
        if (
            settlement is None
            or settlement.answered_at is None
            or (settlement.user_answer or "").strip() != answer.strip()
        ):
            raise AnswerConflictError("The question is already closed")
        return Answered(question)
