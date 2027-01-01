"""Knowledge-point use cases: the one place mastery, grading and scheduling meet storage."""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from functools import partial
from hashlib import sha256
from typing import Any, Literal
from uuid import UUID, uuid4, uuid5
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from app.kernel.artifacts import current_write_context
from app.learning.answer_log import AnswerLog, LoggedAnswer
from app.learning.card_import import ParsedCards, parse_cards
from app.learning.grading import Verdict, question_fingerprint
from app.learning.mastery import MASTERED_AT, Evidence, compute_mastery, consolidated_times
from app.learning.models import (
    AnswerRecord,
    ErrorCause,
    Grade,
    KnowledgeKind,
    KnowledgePoint,
    MasterySource,
    MatchPoint,
    QuestionType,
)
from app.learning.point_changes import BulkUpdate, PointChangeStore, UndoableEdit, UndoResult
from app.learning.point_names import Named, find_names, needs_context
from app.learning.relations import plan_merge
from app.learning.review_stats import ReviewSummary, summarize_reviews
from app.learning.scheduling import ReviewState, advance, after_answer, needs_attention
from app.learning.source_match import TermOccurrence, normalize_key, to_utf16_offsets
from app.learning.store import (
    ANSWER_PAGE_LIMIT,
    EVIDENCE_LIMIT,
    IMPORT_LOOKUP_BATCH,
    NEW_CARDS_PER_DAY,
    UNSET,
    AnswerHistory,
    AnswerNotFoundError,
    CardChangedError,
    ImportChangedError,
    ImportReceipt,
    KnowledgeStore,
    KnowledgeStoreError,
    NewCardQuota,
    PointLimitError,
    PointQuery,
    PointState,
    PointSummary,
    PointUpsert,
    QuestionClose,
    ReviewDecision,
    ReviewRecord,
    TermHolder,
    Unset,
    holder_content,
)
from app.learning.suggestion_store import SuggestionStore, suggestion_lock
from app.learning.suggestions import DefinitionSource, MatchSuggestion, Suggestion, SuggestionState
from app.shared.logger import get_logger

logger = get_logger(__name__)

MAX_POINTS_PER_USER = 2000
_SUBMISSION_NAMESPACE = UUID("86113025-70ec-49cf-b7b2-fa330b04e9e8")
_POINT_NAMESPACE = UUID("3f0c9b52-6a1e-4d0b-9f57-2c8e1a7d4b96")
# Due cards a review session loads at most; the next call continues with what is still due.
DUE_LIMIT = 50
# Timezone names that exist in some tz databases but are not valid IANA zones.
_INVALID_TIMEZONES = frozenset({"localtime", "posixrules", "Factory"})
_TIMEZONE_NAMES = available_timezones() - _INVALID_TIMEZONES


class PointNotFoundError(LookupError):
    """The user has no knowledge point with this id."""


class PointInTrashError(LookupError):
    """The knowledge point is in the trash; `point` is the trashed point."""

    def __init__(self, point: KnowledgePoint) -> None:
        super().__init__("This knowledge point is in the trash")
        self.point = point


class MasteryChangedError(ValueError):
    """The current mastery state conflicts with the requested undo."""


class InvalidInputError(ValueError):
    """The submitted term, answer or grounding cannot be accepted."""


class DuplicateQuestionError(ValueError):
    """The question restates one the user already answered correctly."""


class SuggestionConflictError(ValueError):
    """A decision is incompatible with the suggestion's current state."""


class SubmissionConflictError(ValueError):
    """The user already submitted a different answer with this id."""


class ImportPlanChangedError(ValueError):
    """The knowledge points changed after the preview, so the confirmed plan no longer applies."""

    code = "import_plan_changed"


class ImportIdReusedError(ValueError):
    """This import ID already identifies a different confirmed import."""

    code = "import_id_reused"


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _timezone(tz_name: str) -> ZoneInfo:
    if not tz_name or len(tz_name) > 64 or tz_name not in _TIMEZONE_NAMES:
        raise InvalidInputError("Unknown timezone")
    try:
        return ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError):
        raise InvalidInputError("Unknown timezone") from None


def _log(action: str) -> None:
    logger.info(
        "Knowledge point %s",
        action,
        extra={"event_domain": "learning", "event_action": action, "event_outcome": "success"},
    )


@dataclass(frozen=True)
class PointView:
    point: KnowledgePoint
    needs_attention: bool

    @property
    def review_state(self) -> ReviewState:
        return ReviewState(self.point.review_step, self.point.next_review_at)


@dataclass(frozen=True)
class PointEditView:
    """An edited or merged point and the change record that undoes the write; `change_id` is None without one."""

    view: PointView
    change_id: str | None


@dataclass(frozen=True)
class MasteryUndo:
    before: PointState
    after: PointState


@dataclass(frozen=True)
class PointSummaryView:
    summary: PointSummary
    needs_attention: bool


@dataclass(frozen=True)
class PointListing:
    """A page of the point list and the number of points matching the filters in total."""

    items: list[PointSummaryView]
    total: int


@dataclass(frozen=True)
class AnswerView:
    record: AnswerRecord
    counts_toward_mastery: bool


@dataclass(frozen=True)
class SubmittedAnswer:
    view: PointView
    answer: AnswerView
    created: bool


@dataclass(frozen=True)
class PointDetail:
    view: PointView
    answers: list[AnswerView]
    # True when the point has older answers than the ones listed.
    answers_truncated: bool = False


@dataclass(frozen=True)
class AnswerInput:
    """A question, the learner's answer and the verdict on that answer."""

    question_type: QuestionType
    stem: str
    expected_answer: str
    user_answer: str
    verdict: Verdict
    error_cause: ErrorCause | None = None
    task_id: str | None = None
    source_sentence: str | None = None
    source_start: int | None = None
    source_end: int | None = None


def _fingerprint(point_id: str, data: AnswerInput) -> str:
    return question_fingerprint(
        point_id=point_id,
        task_id=data.task_id,
        source_sentence=data.source_sentence,
        stem=data.stem,
        expected_answer=data.expected_answer,
    )


@dataclass(frozen=True)
class AnswerOutcome:
    view: PointView
    answer: AnswerRecord
    previous_mastery: int


@dataclass(frozen=True)
class MatchedPoint:
    point: MatchPoint
    needs_attention: bool


@dataclass(frozen=True)
class TermMatch:
    view: MatchedPoint
    occurrences: list[tuple[int, int]]


@dataclass(frozen=True)
class SuggestionMatch:
    suggestion: Suggestion
    occurrences: list[tuple[int, int]]


@dataclass(frozen=True)
class MatchResult:
    point_count: int
    matches: list[TermMatch]
    suggestion_count: int
    suggestions: list[SuggestionMatch]


class PointNames:
    """Match points and optional pending suggestions using one snapshot of note meanings."""

    def __init__(
        self,
        points: Iterable[KnowledgePoint | MatchPoint],
        meanings: Mapping[str, Mapping[str, str]],
        suggestions: Iterable[MatchSuggestion] = (),
    ) -> None:
        self._names = [Named(point.id, point.term, point.aliases) for point in points]
        self._ids = {name.key for name in self._names}
        self._meanings = meanings
        self._unscoped_terms: dict[str, str] = {}
        if suggestions:
            # Reserve confirmed aliases too, even when a suggestion uses one as its primary term.
            reserved = {normalize_key(name) for point in self._names for name in (point.term, *point.aliases)}
            for item in suggestions:
                if item.id in self._ids:
                    continue
                aliases = tuple(alias for alias in item.aliases if normalize_key(alias) not in reserved)
                term = "" if item.term_key in reserved else item.term
                if needs_context(term):
                    self._unscoped_terms[item.term_key] = item.id
                    aliases = (term, *aliases)
                    term = ""
                self._names.append(Named(item.id, term, aliases))
                self._ids.add(item.id)

    def find(self, task_id: str | None, text: str) -> list[TermOccurrence]:
        # A name assigned to an out-of-scope suggestion cannot stand for a confirmed point here.
        local = self._meanings.get(task_id, {}) if task_id else self._unscoped_terms
        meanings = {key: target if target in self._ids else "" for key, target in local.items()}
        return find_names(text, self._names, meanings)


def _card_version(point: KnowledgePoint) -> str:
    content = f"{point.id}:{point.content_version}:{point.review_step}:{point.next_review_at}:{point.reset_at}"
    return sha256(content.encode()).hexdigest()


@dataclass(frozen=True)
class ReviewCard:
    """One presentation of a due or new point; `review_id` makes its grade submission idempotent."""

    review_id: str
    point: KnowledgePoint
    is_new: bool = False

    @property
    def card_version(self) -> str:
        return _card_version(self.point)


@dataclass(frozen=True)
class ReviewOutcome:
    view: PointView
    review: ReviewRecord
    created: bool


@dataclass(frozen=True)
class ReviewStatsView:
    timezone: str
    summary: ReviewSummary


# What an import does with a term that a point already holds.
OnExisting = Literal["keep", "update"]
ImportStatus = Literal["new", "kept", "trashed", "update", "restore", "duplicate"]


@dataclass(frozen=True)
class ImportRowView:
    line: int
    term: str
    definition: str
    tags: str
    status: ImportStatus
    course: str | None = None
    kind: KnowledgeKind | None = None


@dataclass(frozen=True)
class ImportErrorView:
    line: int
    message: str


@dataclass(frozen=True)
class ImportPlan:
    plan_version: str
    course_id: str | None
    unknown_courses: tuple[str, ...]
    total_rows: int
    new_rows: int
    update_rows: int
    restore_rows: int
    kept_rows: int
    trashed_rows: int
    duplicate_rows: int
    error_rows: int
    rows: tuple[ImportRowView, ...]
    errors: tuple[ImportErrorView, ...]


@dataclass(frozen=True)
class ImportOutcome:
    plan: ImportPlan
    created: int
    updated: int
    imported: int


@dataclass(frozen=True)
class _PlannedImport:
    """The plan an import file makes against the stored knowledge points."""

    statuses: list[ImportStatus | None]
    errors: list[ImportErrorView]
    holders: dict[str, TermHolder]
    writes: list[PointUpsert]
    plan_version: str
    row_courses: list[str | None]
    unknown_courses: list[str]


def _compact_json(payload: object) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def _request_digest(content: bytes, course_id: str | None, on_existing: OnExisting) -> str:
    """Identifies an import request: the file content, its course and its conflict choice."""
    return sha256(_compact_json([sha256(content).hexdigest(), course_id, on_existing]).encode()).hexdigest()


def _plan_version(
    request_digest: str,
    parsed: ParsedCards,
    statuses: Sequence[ImportStatus | None],
    errors: Sequence[ImportErrorView],
    holders: Mapping[str, TermHolder],
    courses: Mapping[str, str],
    row_courses: Sequence[str | None],
    unknown_courses: Sequence[str],
) -> str:
    payload = [
        request_digest,
        [[row.line, status] for row, status in zip(parsed.rows, statuses, strict=True)],
        [[error.line, error.message] for error in errors],
        [[term_key, *holder_content(holders[term_key])] for term_key in sorted(holders)],
        [[course_id, name] for course_id, name in sorted(courses.items())],
        list(row_courses),
        list(unknown_courses),
    ]
    return sha256(_compact_json(payload).encode()).hexdigest()


def _resolve_import_courses(
    course_id: str | None,
    courses: Mapping[str, str],
    parsed: ParsedCards,
) -> tuple[list[str | None], list[str]]:
    """Match each parsed row's course label to an existing course id, and list unmatched
    labels in first-seen order.

    With `course_id` every row takes that course. Without it each row takes the course whose id
    matches the row's course id, then the one course whose trimmed name uniquely matches the row's
    course name. Rows without a matched course get None here; the caller decides their course.
    """
    if course_id is not None:
        return [course_id] * len(parsed.rows), []
    if not parsed.has_courses:
        raise InvalidInputError("Choose a course for this file")
    by_name: dict[str, list[str]] = {}
    for existing_id, existing_name in courses.items():
        by_name.setdefault(existing_name.strip(), []).append(existing_id)
    resolved_ids: list[str | None] = []
    unknown: list[str] = []
    seen_unknown: set[str] = set()
    for row in parsed.rows:
        resolved: str | None = None
        if row.course_id is not None and row.course_id in courses:
            resolved = row.course_id
        elif row.course is not None:
            matches = by_name.get(row.course.strip(), [])
            if len(matches) == 1:
                resolved = matches[0]
        label = row.course if row.course is not None else row.course_id
        if resolved is None and label is not None and label not in seen_unknown:
            seen_unknown.add(label)
            unknown.append(label)
        resolved_ids.append(resolved)
    return resolved_ids, unknown


def _import_outcome(
    course_id: str | None,
    parsed: ParsedCards,
    statuses: Sequence[ImportStatus | None],
    errors: Sequence[ImportErrorView],
    plan_version: str,
    *,
    row_courses: Sequence[str | None],
    unknown_courses: Sequence[str],
    committed: bool,
) -> ImportOutcome:
    """Build the response of a preview, a first confirmation or a receipt resend."""
    rows = tuple(
        ImportRowView(row.line, row.term, row.definition, row.tags, status, course=course, kind=row.kind)
        for row, status, course in zip(parsed.rows, statuses, row_courses, strict=True)
        if status is not None
    )
    totals = Counter(status for status in statuses if status is not None)
    plan = ImportPlan(
        plan_version=plan_version,
        course_id=course_id,
        unknown_courses=tuple(unknown_courses),
        total_rows=parsed.total_rows,
        new_rows=totals["new"],
        update_rows=totals["update"],
        restore_rows=totals["restore"],
        kept_rows=totals["kept"],
        trashed_rows=totals["trashed"],
        duplicate_rows=totals["duplicate"],
        error_rows=len(errors),
        rows=rows,
        errors=tuple(errors),
    )
    created = totals["new"] if committed else 0
    updated = totals["update"] + totals["restore"] if committed else 0
    return ImportOutcome(plan=plan, created=created, updated=updated, imported=created + updated)


def _receipt_result(planned: _PlannedImport) -> str:
    return _compact_json(
        {
            "plan_version": planned.plan_version,
            "statuses": planned.statuses,
            "errors": [[error.line, error.message] for error in planned.errors],
            "row_courses": planned.row_courses,
            "unknown_courses": planned.unknown_courses,
        }
    )


def _receipt_outcome(receipt: ImportReceipt, course_id: str | None, parsed: ParsedCards) -> ImportOutcome:
    """Rebuild the outcome a stored receipt recorded for this request."""
    record: dict[str, Any] = json.loads(receipt.result)
    errors = [ImportErrorView(line, message) for line, message in record["errors"]]
    row_courses = record.get("row_courses", [None] * len(parsed.rows))
    unknown_courses = record.get("unknown_courses", [])
    return _import_outcome(
        course_id,
        parsed,
        record["statuses"],
        errors,
        record["plan_version"],
        row_courses=row_courses,
        unknown_courses=unknown_courses,
        committed=True,
    )


class KnowledgeService:
    def __init__(
        self,
        store: KnowledgeStore,
        clock: Callable[[], datetime] = _utc_now,
        *,
        suggestions: SuggestionStore | None = None,
        changes: PointChangeStore | None = None,
        answers: AnswerLog | None = None,
    ) -> None:
        from app.learning.knowledge_backend import get_answer_log, get_change_store, get_suggestion_store

        self._store = store
        self._suggestions = suggestions if suggestions is not None else get_suggestion_store()
        self._changes = changes if changes is not None else get_change_store()
        self._answers = answers if answers is not None else get_answer_log()
        self._clock = clock

    # --- points ---

    def view(self, point: KnowledgePoint) -> PointView:
        state = ReviewState(point.review_step, point.next_review_at)
        return PointView(point, needs_attention(point.mastery, state, self._clock()))

    def _owned(self, clerk_user_id: str, point_id: str) -> KnowledgePoint:
        point = self._store.get_point(clerk_user_id, point_id)
        if point is None:
            raise PointNotFoundError(point_id)
        return point

    def list_points(self, clerk_user_id: str) -> list[PointView]:
        return [self.view(point) for point in self._store.list_points(clerk_user_id)]

    def search_points(self, clerk_user_id: str, query: PointQuery) -> PointListing:
        page = self._store.search_points(clerk_user_id, query)
        now = self._clock()
        return PointListing(
            items=[
                PointSummaryView(
                    summary,
                    needs_attention(summary.mastery, ReviewState(summary.review_step, summary.next_review_at), now),
                )
                for summary in page.points
            ],
            total=page.total,
        )

    def get_point(self, clerk_user_id: str, point_id: str) -> PointDetail:
        point = self._owned(clerk_user_id, point_id)
        page = self._store.list_answers(clerk_user_id, point_id, ANSWER_PAGE_LIMIT)
        return PointDetail(
            view=self.view(point),
            answers=[AnswerView(answer, self._counts(point, answer)) for answer in page.answers],
            answers_truncated=page.truncated,
        )

    @staticmethod
    def _counts(point: KnowledgePoint, answer: AnswerRecord) -> bool:
        if answer.voided_at is not None:
            return False
        return point.reset_at is None or answer.answered_at > point.reset_at

    def create_point(
        self,
        clerk_user_id: str,
        *,
        term: str,
        kind: KnowledgeKind | None = None,
        definition: str | None = None,
        course_id: str | None = None,
        submission_id: str | None = None,
        source_task_id: str | None = None,
    ) -> tuple[PointView, bool]:
        """Add a point; False marks a repeat of a recorded submission, and a term another point holds raises TermTakenError."""
        term = " ".join(term.split())
        term_key = normalize_key(term)
        if not term_key:
            raise InvalidInputError("The term is blank")
        # Manual point ids distinguish retries from new submissions for an already held term.
        identity = [clerk_user_id, submission_id or "", term_key, kind or "", definition or ""]
        if course_id is not None:
            identity.append(course_id)
        point_id = str(uuid5(_POINT_NAMESPACE, "\x1f".join(identity)))
        with suggestion_lock(clerk_user_id):
            item = self._suggestions.for_term(clerk_user_id, term_key)
            waiting = item if item and item.state == SuggestionState.SUGGESTED else None
            view, created = self._insert_point(
                clerk_user_id,
                point_id,
                term,
                term_key,
                kind,
                definition,
                waiting,
                course_id=course_id,
                source_task_id=source_task_id,
            )
            if item and item.state == SuggestionState.IGNORED:
                self._suggestions.repoint(clerk_user_id, item.id, view.point.id)
            return view, created

    def _insert_point(
        self,
        user: str,
        point_id: str,
        term: str,
        term_key: str,
        kind: KnowledgeKind | None,
        definition: str | None,
        suggestion: Suggestion | None = None,
        *,
        course_id: str | None = None,
        source_task_id: str | None = None,
    ) -> tuple[PointView, bool]:
        source_url = None
        source = DefinitionSource.USER
        if suggestion and not (definition and definition.strip()):
            definition = suggestion.definition
            source_url = suggestion.source_url
            source = suggestion.definition_source
        try:
            point, created = self._store.create_point(
                user,
                term=term,
                term_key=term_key,
                kind=kind,
                definition=definition,
                aliases=suggestion.aliases if suggestion else (),
                source_url=source_url,
                definition_source=source.value,
                point_id=point_id,
                source_task_id=source_task_id,
                course_id=course_id,
                limit=MAX_POINTS_PER_USER,
                writer=current_write_context(),
            )
        except PointLimitError as exc:
            raise InvalidInputError(str(exc)) from exc
        if suggestion:
            self._set_state(suggestion, SuggestionState.ACCEPTED, point_id=point.id)
        if created:
            _log("point_created")
        return self.view(point), created

    def _set_state(self, item: Suggestion, state: SuggestionState, *, point_id: str | None = None) -> None:
        previous = SuggestionState.IGNORED if state == SuggestionState.SUGGESTED else SuggestionState.SUGGESTED
        changed = self._suggestions.set_state(
            item.clerk_user_id, item.id, state, allowed={previous}, point_id=point_id
        )
        if changed is None:
            raise SuggestionConflictError("This decision does not apply to the suggestion's current state")

    def decide_suggestion(self, item: Suggestion, state: SuggestionState) -> PointView | None:
        # Serialize competing decisions across the point insert and the suggestion state change.
        with suggestion_lock(item.clerk_user_id):
            if state != SuggestionState.ACCEPTED:
                if state == SuggestionState.IGNORED and self._store.get_point(item.clerk_user_id, item.id):
                    raise SuggestionConflictError("This suggestion already has a knowledge point")
                self._set_state(item, state)
                return None
            current = self._suggestions.get(item.clerk_user_id, item.id)
            if current is None or current.state == SuggestionState.IGNORED:
                raise SuggestionConflictError("Restore the suggestion before accepting it")
            # A retry can arrive after the point was edited or before its suggestion was settled.
            point = self._store.get_point(item.clerk_user_id, item.id)
            if point is not None:
                self._set_state(current, state)
                return self.view(point)
            if current.state == SuggestionState.ACCEPTED:
                raise SuggestionConflictError("The accepted point is no longer available")
            return self._insert_point(
                current.clerk_user_id,
                current.id,
                current.term,
                current.term_key,
                current.kind,
                None,
                current,
                source_task_id=current.source_task_id,
            )[0]

    def update_point(
        self,
        clerk_user_id: str,
        point_id: str,
        *,
        base_version: str,
        term: str | None = None,
        kind: KnowledgeKind | None = None,
        definition: str | None = None,
        course_id: str | None | Unset = UNSET,
    ) -> PointEditView:
        """Change the term, kind, definition or course of a point read at `base_version`.

        Changed content raises StalePointError; a term another point holds raises TermTakenError;
        a point in the trash raises PointInTrashError.
        """
        term_key = None
        if term is not None:
            term = " ".join(term.split())
            term_key = normalize_key(term)
            if not term_key:
                raise InvalidInputError("The term is blank")
        edited = self._store.update_point(
            clerk_user_id,
            point_id,
            base_version=base_version,
            term=term,
            term_key=term_key,
            kind=kind,
            definition=definition,
            course_id=course_id,
            writer=current_write_context(),
        )
        if edited is None:
            trashed = self._store.trashed_point(clerk_user_id, point_id)
            if trashed is not None:
                raise PointInTrashError(trashed)
            raise PointNotFoundError(point_id)
        _log("point_edited")
        return PointEditView(self.view(edited.point), edited.change_id)

    def update_points(
        self,
        clerk_user_id: str,
        point_ids: Sequence[str],
        *,
        kind: KnowledgeKind | None = None,
        course_id: str | None | Unset = UNSET,
    ) -> BulkUpdate:
        """Change the kind or course of several points in one transaction and record the edit."""
        if kind is None and isinstance(course_id, Unset):
            raise InvalidInputError("Give a kind or a course to change")
        result = self._changes.update_points(
            clerk_user_id, point_ids, kind=kind, course_id=course_id, writer=current_write_context()
        )
        if result.change_id is not None:
            _log("points_updated")
        return result

    def delete_point(self, clerk_user_id: str, point_id: str) -> None:
        if not self._store.delete_point(clerk_user_id, point_id):
            raise PointNotFoundError(point_id)
        _log("point_deleted")

    def delete_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> tuple[list[str], list[str]]:
        """Move the listed live points to the trash; return the moved ids and the ids not live for this user."""
        unique = list(dict.fromkeys(point_ids))
        deleted = self._store.delete_points(clerk_user_id, unique)
        moved = set(deleted)
        missing = [point_id for point_id in unique if point_id not in moved]
        if deleted:
            _log("points_deleted")
        return deleted, missing

    def restore_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> tuple[list[str], list[str]]:
        """Bring listed trashed points back within the retention window; return the restored and the rest."""
        unique = list(dict.fromkeys(point_ids))
        restored = self._store.restore_points(clerk_user_id, unique)
        back = set(restored)
        missing = [point_id for point_id in unique if point_id not in back]
        if restored:
            _log("points_restored")
        return restored, missing

    def merge_points(
        self, clerk_user_id: str, target_id: str, source_id: str, *, adopt_explanation: bool = False
    ) -> PointEditView:
        """Fold `source_id` into `target_id`: answers and relations move to the target.

        `plan_merge` decides which relations survive; a merge that would make a point require
        or contain itself through others raises RelationCycleError and changes nothing.
        """
        if target_id == source_id:
            raise InvalidInputError("A knowledge point cannot be merged into itself")
        with suggestion_lock(clerk_user_id):
            merged = self._store.merge_points(
                clerk_user_id,
                target_id,
                source_id,
                partial(plan_merge, target_id, source_id),
                adopt_explanation=adopt_explanation,
                writer=current_write_context(),
            )
            if merged is None:
                raise PointNotFoundError(f"{target_id}, {source_id}")
        _log("points_merged")
        return PointEditView(self.view(merged.point), merged.change_id)

    def undo_change(self, clerk_user_id: str, change_id: str) -> UndoResult:
        """Undo one edit or merge record of the user; a merge undo also rewrites note scans."""
        with suggestion_lock(clerk_user_id):
            result = self._changes.undo(clerk_user_id, change_id, writer=current_write_context())
        _log("change_undone")
        return result

    def undoable_edits(self, clerk_user_id: str, point_id: str) -> list[UndoableEdit]:
        """Retained edits of this point that undo would still restore, newest first."""
        return self._changes.undoable_edits(clerk_user_id, point_id)

    def export_points(
        self, clerk_user_id: str, point_ids: Sequence[str] | None = None
    ) -> tuple[list[KnowledgePoint], list[str]]:
        """Every live point, or the listed ones; the ids that are not a live point of the user are missing."""
        points = self._store.list_points(clerk_user_id)
        if point_ids is None:
            return points, []
        unique = list(dict.fromkeys(point_ids))
        present = {point.id for point in points}
        wanted = set(unique)
        selected = [point for point in points if point.id in wanted]
        missing = [point_id for point_id in unique if point_id not in present]
        return selected, missing

    def list_answers(
        self,
        clerk_user_id: str,
        *,
        point_id: str | None = None,
        wrong_only: bool = True,
        limit: int = ANSWER_PAGE_LIMIT,
        offset: int = 0,
    ) -> tuple[list[LoggedAnswer], int]:
        """The user's answers on live points, newest first, with the total matching count."""
        return self._answers.search(
            clerk_user_id, point_id=point_id, wrong_only=wrong_only, limit=limit, offset=offset
        )

    # --- answers ---

    def submit_answer(
        self, clerk_user_id: str, point_id: str, submission_id: str, data: AnswerInput
    ) -> SubmittedAnswer:
        """Record a submission once per user and return its current contribution to mastery."""
        answer_id = str(uuid5(_SUBMISSION_NAMESPACE, f"{clerk_user_id}\x1f{submission_id}"))
        answer = self._store.get_answer(clerk_user_id, answer_id)
        if answer is None:
            try:
                result = self.record_answer(clerk_user_id, point_id, data, answer_id=answer_id)
            except (DuplicateQuestionError, KnowledgeStoreError):
                # A concurrent submission or a lost commit response can leave the answer in storage.
                answer = self._store.get_answer(clerk_user_id, answer_id)
                if answer is None:
                    raise
            else:
                return SubmittedAnswer(
                    result.view, AnswerView(result.answer, self._counts(result.view.point, result.answer)), created=True
                )

        if (
            answer.point_id != point_id
            or answer.fingerprint != _fingerprint(point_id, data)
            or answer.question_type != data.question_type
            or answer.user_answer != data.user_answer
            or answer.correct != data.verdict.correct
            or answer.error_cause != data.error_cause
        ):
            raise SubmissionConflictError("This submission id was already used for another answer")
        point = self._owned(clerk_user_id, point_id)
        return SubmittedAnswer(self.view(point), AnswerView(answer, self._counts(point, answer)), created=False)

    def record_answer(
        self,
        clerk_user_id: str,
        point_id: str,
        data: AnswerInput,
        *,
        close: QuestionClose | None = None,
        answer_id: str | None = None,
    ) -> AnswerOutcome:
        """Record a judged answer as evidence on a point; `close` settles its quiz question in the same transaction."""
        correct = data.verdict.correct
        if correct and data.error_cause is not None:
            raise InvalidInputError("An error cause only applies to a wrong answer")
        grade = Grade.GOOD if correct else Grade.AGAIN
        now = self._clock()
        recorded: list[tuple[AnswerRecord, int]] = []

        fingerprint = _fingerprint(point_id, data)

        def decide(point: KnowledgePoint, history: AnswerHistory) -> tuple[AnswerRecord, PointState]:
            # Runs inside the store's transaction, with the point locked: the history is current.
            if history.restated:
                raise DuplicateQuestionError("This question restates one already answered correctly")
            answer = AnswerRecord(
                id=answer_id if answer_id is not None else str(uuid4()),
                point_id=point.id,
                clerk_user_id=clerk_user_id,
                question_type=data.question_type,
                stem=data.stem,
                expected_answer=data.expected_answer,
                user_answer=data.user_answer,
                correct=correct,
                grade=grade,
                error_cause=data.error_cause,
                task_id=data.task_id,
                source_sentence=data.source_sentence,
                source_start=data.source_start,
                source_end=data.source_end,
                fingerprint=fingerprint,
                answered_at=now,
                writer=current_write_context(),
            )
            counted = consolidated_times(history.summaries)
            schedule = after_answer(
                ReviewState(point.review_step, point.next_review_at),
                point.kind,
                grade,
                now,
                counted[-1] if counted else None,
            )
            keeps_manual_mastery = point.mastery_source is MasterySource.MANUAL and correct
            evidence: list[Evidence] = [*history.summaries, answer]
            state = PointState(
                mastery=point.mastery if keeps_manual_mastery else compute_mastery(evidence),
                mastery_source=MasterySource.MANUAL if keeps_manual_mastery else MasterySource.COMPUTED,
                reset_at=point.reset_at,
                review_step=schedule.step,
                next_review_at=schedule.next_review_at,
            )
            recorded.append((answer, point.mastery))
            return answer, state

        updated = self._store.record_answer(
            clerk_user_id, point_id, fingerprint, decide, history_limit=EVIDENCE_LIMIT, close=close
        )
        if updated is None:
            raise PointNotFoundError(point_id)
        _log("answer_recorded")
        answer, previous_mastery = recorded[-1]
        return AnswerOutcome(self.view(updated), answer, previous_mastery)

    def void_answer(
        self, clerk_user_id: str, point_id: str, answer_id: str, voided: bool = True
    ) -> tuple[PointView, bool]:
        """Void or restore one recorded answer and recompute mastery from the remaining evidence."""
        now = self._clock()

        def decide(point: KnowledgePoint, history: AnswerHistory) -> PointState:
            if point.mastery_source is MasterySource.MANUAL:
                return PointState.from_point(point)
            return PointState(
                compute_mastery(history.summaries),
                MasterySource.COMPUTED,
                point.reset_at,
                point.review_step,
                point.next_review_at,
            )

        try:
            result = self._store.void_answer(
                clerk_user_id, point_id, answer_id, now, decide, voided=voided
            )
        except AnswerNotFoundError:
            raise PointNotFoundError(answer_id) from None
        if result is None:
            raise PointNotFoundError(point_id)
        updated, changed = result
        if changed:
            _log("answer_voided" if voided else "answer_restored")
        else:
            _log("answer_unchanged")
        return self.view(updated), changed

    # --- manual overrides ---

    def mark_mastered(self, clerk_user_id: str, point_id: str) -> tuple[PointView, MasteryUndo]:
        def decide(point: KnowledgePoint) -> PointState:
            schedule = advance(ReviewState(), point.kind, Grade.EASY, self._clock())
            return PointState(MASTERED_AT, MasterySource.MANUAL, point.reset_at, schedule.step, schedule.next_review_at)

        return self._change_mastery(clerk_user_id, point_id, decide)

    def reset(self, clerk_user_id: str, point_id: str) -> tuple[PointView, MasteryUndo]:
        return self._change_mastery(
            clerk_user_id,
            point_id,
            lambda _: PointState(0, MasterySource.COMPUTED, self._clock(), ReviewState().step, None),
        )

    def _change_mastery(
        self, clerk_user_id: str, point_id: str, decide: ReviewDecision
    ) -> tuple[PointView, MasteryUndo]:
        before: PointState

        def capture(point: KnowledgePoint) -> PointState:
            nonlocal before
            before = PointState.from_point(point)
            return decide(point)

        updated = self._store.change_state(clerk_user_id, point_id, capture)
        if updated is None:
            raise PointNotFoundError(point_id)
        return self.view(updated), MasteryUndo(before, PointState.from_point(updated))

    def undo_mastery(self, clerk_user_id: str, point_id: str, undo: MasteryUndo) -> PointView:
        def decide(point: KnowledgePoint) -> PointState:
            if PointState.from_point(point) not in (undo.before, undo.after):
                raise MasteryChangedError("Mastery changed since then")
            return undo.before

        updated = self._store.change_state(clerk_user_id, point_id, decide)
        if updated is None:
            raise PointNotFoundError(point_id)
        return self.view(updated)

    # --- matching ---

    def match_text(self, clerk_user_id: str, text: str, task_id: str | None = None) -> MatchResult:
        """Match confirmed points and waiting suggestions in the same pass."""
        now = self._clock()
        points = {point.id: point for point in self._store.list_match_points(clerk_user_id)}
        waiting = self._suggestions.list_match_suggestions(clerk_user_id, task_id)
        meanings = self._suggestions.meanings(clerk_user_id) if task_id else {}
        occurrences = PointNames(points.values(), meanings, waiting).find(task_id, text)
        # Offsets go to a browser, which counts UTF-16 code units.
        starts = to_utf16_offsets(text, [occurrence.start for occurrence in occurrences])
        ends = to_utf16_offsets(text, [occurrence.end for occurrence in occurrences])
        grouped: dict[str, list[tuple[int, int]]] = {}
        for occurrence, start, end in zip(occurrences, starts, ends, strict=True):
            grouped.setdefault(occurrence.key, []).append((start, end))
        matches = [
            TermMatch(
                MatchedPoint(
                    points[point_id],
                    needs_attention(
                        points[point_id].mastery,
                        ReviewState(points[point_id].review_step, points[point_id].next_review_at),
                        now,
                    ),
                ),
                spans,
            )
            for point_id, spans in grouped.items()
            if point_id in points
        ]
        details = self._suggestions.get_waiting(clerk_user_id, grouped.keys() - points.keys())
        suggestions = [SuggestionMatch(details[key], spans) for key, spans in grouped.items() if key in details]
        return MatchResult(len(points), matches, len(waiting), suggestions)

    # --- review sessions ---

    def due_reviews(
        self,
        clerk_user_id: str,
        *,
        course_id: str | None = None,
        limit: int = DUE_LIMIT,
        tz_name: str = "UTC",
    ) -> list[ReviewCard]:
        """The user's due points followed by today's new cards, each with a fresh presentation id.

        Due cards are ordered by due time and capped by `limit`. New cards are unscheduled points
        ordered by creation time, capped by the daily allowance `NEW_CARDS_PER_DAY` for the local
        calendar day in `tz_name`; cards graded as new today consume that allowance.
        """
        quota = NewCardQuota(_timezone(tz_name), NEW_CARDS_PER_DAY)
        now = self._clock()
        due_points = self._store.list_due_points(clerk_user_id, now, course_id, limit)
        introduced = self._store.new_cards_introduced(clerk_user_id, *quota.bounds(now))
        allowance = min(max(0, quota.limit - introduced), limit)
        new_points = (
            self._store.list_new_points(clerk_user_id, course_id, allowance) if allowance > 0 else []
        )
        return [ReviewCard(str(uuid4()), point) for point in due_points] + [
            ReviewCard(str(uuid4()), point, is_new=True) for point in new_points
        ]

    def grade_review(
        self, clerk_user_id: str, review_id: str, point_id: str, grade: Grade, card_version: str, tz_name: str
    ) -> ReviewOutcome:
        """Record one graded card and advance its schedule; a repeated id returns the same result."""
        quota = NewCardQuota(_timezone(tz_name), NEW_CARDS_PER_DAY)
        now = self._clock()

        def decide(point: KnowledgePoint) -> PointState:
            if card_version != _card_version(point):
                raise CardChangedError("This card has changed. Refresh the review queue.")
            schedule = advance(ReviewState(point.review_step, point.next_review_at), point.kind, grade, now)
            return PointState(
                mastery=point.mastery,
                mastery_source=point.mastery_source,
                reset_at=point.reset_at,
                review_step=schedule.step,
                next_review_at=schedule.next_review_at,
            )

        result = self._store.record_review(clerk_user_id, point_id, review_id, grade, now, decide, quota=quota)
        if result is None:
            raise PointNotFoundError(point_id)
        _log("review_recorded")
        state = ReviewState(result.point.review_step, result.point.next_review_at)
        view = PointView(result.point, needs_attention(result.point.mastery, state, now))
        return ReviewOutcome(view, result.review, result.created)

    def review_stats(self, clerk_user_id: str, tz_name: str) -> ReviewStatsView:
        """Daily review counts for the last 365 local days in `tz_name` and the streaks they imply."""
        zone = _timezone(tz_name)
        now = self._clock()
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        today = now.astimezone(zone).date()
        start = today - timedelta(days=364)
        since = datetime.combine(start, time.min, tzinfo=zone).astimezone(UTC)
        counts = self._store.review_days(clerk_user_id, since, tz_name)
        return ReviewStatsView(timezone=tz_name, summary=summarize_reviews(counts, today))

    # --- card import ---

    def _plan_import(
        self,
        clerk_user_id: str,
        course_id: str | None,
        courses: Mapping[str, str],
        parsed: ParsedCards,
        on_existing: OnExisting,
        request_digest: str,
    ) -> _PlannedImport:
        resolved_ids, unknown_courses = _resolve_import_courses(course_id, courses, parsed)
        keys = [row.term_key for row in parsed.rows if not row.duplicate]
        holders: dict[str, TermHolder] = {}
        for start in range(0, len(keys), IMPORT_LOOKUP_BATCH):
            holders.update(self._store.term_holders(clerk_user_id, keys[start : start + IMPORT_LOOKUP_BATCH]))
        remaining = max(0, MAX_POINTS_PER_USER - len(self._store.list_match_points(clerk_user_id)))
        errors = [ImportErrorView(error.line, error.message) for error in parsed.errors]
        statuses: list[ImportStatus | None] = []
        writes: list[PointUpsert] = []
        row_courses: list[str | None] = []

        for index, row in enumerate(parsed.rows):
            held = holders.get(row.term_key)
            row_course_id = resolved_ids[index]
            # An unmatched label keeps the course of the existing point the row lands on; a new
            # point has no course, and an empty cell clears the course so export round-trips.
            unmatched_label = row_course_id is None and (row.course is not None or row.course_id is not None)
            if unmatched_label and held is not None:
                row_course_id = held.point.course_id
            row_courses.append(courses.get(row_course_id) if row_course_id is not None else None)
            if row.duplicate:
                statuses.append("duplicate")
                continue
            status: ImportStatus
            if held is None:
                status = "new"
            elif held.trashed:
                status = "restore" if on_existing == "update" else "trashed"
            else:
                point = held.point
                same_kind = row.kind is None or point.kind == row.kind
                if (point.definition, point.tags, point.course_id) == (row.definition, row.tags, row_course_id) and same_kind:
                    status = "duplicate"
                else:
                    status = "update" if on_existing == "update" else "kept"
            if status in ("new", "restore"):
                if remaining <= 0:
                    errors.append(
                        ImportErrorView(row.line, f"A user can hold at most {MAX_POINTS_PER_USER} knowledge points")
                    )
                    statuses.append(None)
                    continue
                remaining -= 1
            if status in ("new", "update", "restore"):
                writes.append(
                    PointUpsert(
                        id=held.point.id if held is not None else str(uuid4()),
                        term=row.term,
                        term_key=row.term_key,
                        definition=row.definition,
                        course_id=row_course_id,
                        tags=row.tags,
                        kind=row.kind,
                    )
                )
            statuses.append(status)

        errors.sort(key=lambda item: item.line)
        plan_version = _plan_version(
            request_digest, parsed, statuses, errors, holders, courses, row_courses, unknown_courses
        )
        return _PlannedImport(statuses, errors, holders, writes, plan_version, row_courses, unknown_courses)

    def import_cards(
        self,
        clerk_user_id: str,
        course_id: str | None,
        content: bytes,
        *,
        courses: Mapping[str, str] | None = None,
        commit: bool = False,
        on_existing: OnExisting = "keep",
        import_id: str | None = None,
        plan_version: str | None = None,
    ) -> ImportOutcome:
        """Preview an import file or commit the previewed plan.

        With `course_id` every row goes into that course. Without it, a file with a course column
        places each row in the existing course of `courses` whose id matches the row's course id,
        then the one existing course whose trimmed name matches the row's course name; an
        unmatched label keeps the stored course of the existing point the row lands on and gives
        a new point no course, an empty course cell clears the course, and unmatched labels are
        listed in `unknown_courses`. A file without a course column and no `course_id` raises
        InvalidInputError.

        A preview reports every row's status and `plan_version`, the digest of the request's
        file content, course, `on_existing`, the existing courses and the resolved rows, its
        errors and the stored holders of the file's terms. A commit requires `import_id` and
        `plan_version`: recomputing the plan after the preview changed any of them raises
        ImportPlanChangedError without writing. An unchanged plan is written in one store
        transaction together with a receipt under `import_id` that records the resolved courses.
        Resending the same confirmation returns the receipt's result; reusing `import_id` for
        another request raises ImportIdReusedError.
        """
        existing_courses: Mapping[str, str] = courses if courses is not None else {}
        parsed = parse_cards(content)
        if course_id is None and not parsed.has_courses:
            raise InvalidInputError("Choose a course for this file")
        request_digest = _request_digest(content, course_id, on_existing)
        if not commit:
            planned = self._plan_import(
                clerk_user_id, course_id, existing_courses, parsed, on_existing, request_digest
            )
            return _import_outcome(
                course_id,
                parsed,
                planned.statuses,
                planned.errors,
                planned.plan_version,
                row_courses=planned.row_courses,
                unknown_courses=planned.unknown_courses,
                committed=False,
            )
        if not import_id or not plan_version:
            raise InvalidInputError("A confirmed import requires an import ID and a plan version")
        stored = self._store.import_receipt(clerk_user_id, import_id)
        if stored is not None:
            if stored.request_digest != request_digest:
                raise ImportIdReusedError("This import ID is already in use. Preview the file again.")
            return _receipt_outcome(stored, course_id, parsed)
        planned = self._plan_import(
            clerk_user_id, course_id, existing_courses, parsed, on_existing, request_digest
        )
        if plan_version != planned.plan_version:
            raise ImportPlanChangedError("Your knowledge points changed after the preview. Preview the file again.")
        receipt = ImportReceipt(
            import_id=import_id,
            request_digest=request_digest,
            result=_receipt_result(planned),
            created_at=self._clock(),
        )
        try:
            self._store.import_points(
                clerk_user_id,
                planned.writes,
                expected=planned.holders,
                receipt=receipt,
                writer=current_write_context(),
            )
        except ImportChangedError:
            resent = self._store.import_receipt(clerk_user_id, import_id)
            if resent is not None and resent.request_digest == request_digest:
                return _receipt_outcome(resent, course_id, parsed)
            raise ImportPlanChangedError(
                "Your knowledge points changed after the preview. Preview the file again."
            ) from None
        _log("cards_imported")
        return _import_outcome(
            course_id,
            parsed,
            planned.statuses,
            planned.errors,
            planned.plan_version,
            row_courses=planned.row_courses,
            unknown_courses=planned.unknown_courses,
            committed=True,
        )
