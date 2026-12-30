"""Storage seam of the learning domain.

Both persistence backends (SQLAlchemy and the Aurora Data API) implement
`KnowledgeStore`; the service and routes depend only on this protocol. Every
method is scoped to one `clerk_user_id`, so a point or answer that belongs to
someone else is indistinguishable from a missing one.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from enum import Enum, StrEnum
from typing import TYPE_CHECKING, NamedTuple, Protocol
from zoneinfo import ZoneInfo

from app.kernel.artifacts import OpContext
from app.learning.models import AnswerRecord, Grade, KnowledgeKind, KnowledgePoint, MasterySource, MatchPoint
from app.learning.quiz_store import Settlement
from app.learning.relations import LockedRelations, RelationChange

if TYPE_CHECKING:
    from app.persistence.data_api import DataApiTransaction
    from app.persistence.sql_transaction import SqlTransaction


class Unset(Enum):
    """Marks an omitted optional field, so `None` can mean an explicit value."""

    VALUE = "unset"


UNSET = Unset.VALUE


class KnowledgeStoreError(RuntimeError):
    """A knowledge-point persistence operation failed."""


class TermTakenError(ValueError):
    """Another point of the user holds this normalized term; `holder` is that point, unchanged."""

    def __init__(self, holder: KnowledgePoint, *, trashed: bool) -> None:
        super().__init__(holder.term)
        self.holder = holder
        self.trashed = trashed


class TermHolder(NamedTuple):
    """The point of the user holding a term key, live or in the trash."""

    point: KnowledgePoint
    trashed: bool


class ImportChangedError(ValueError):
    """A term's holder is no longer the one the import was planned on; nothing was written."""


def holder_content(holder: TermHolder) -> tuple[object, ...]:
    """What an import plan depends on in a stored holder; learning state stays out."""
    point = holder.point
    return (holder.trashed, point.id, point.term, point.kind, point.definition, point.tags, point.course_id)


def same_holder(expected: TermHolder | None, actual: TermHolder | None) -> bool:
    """Whether the stored holder is the one an import was planned on."""
    if expected is None or actual is None:
        return expected is actual
    return holder_content(expected) == holder_content(actual)


# Stored receipts older than this before a new receipt's `created_at` are dropped when it is written.
IMPORT_RECEIPT_RETENTION = timedelta(days=7)


def receipt_cutoff(created_at: datetime) -> datetime:
    """The instant before which stored import receipts are dropped for a new receipt."""
    moment = created_at if created_at.tzinfo is not None else created_at.replace(tzinfo=UTC)
    return moment.astimezone(UTC) - IMPORT_RECEIPT_RETENTION


class StalePointError(ValueError):
    """The point's content changed since the caller read it; `current` is the stored point."""

    def __init__(self, current: KnowledgePoint) -> None:
        super().__init__(current.term)
        self.current = current


class PointLimitError(ValueError):
    """The user already holds the maximum number of live points."""


class ReviewConflictError(ValueError):
    """The submission conflicts with an earlier review or the current queue."""


class CardChangedError(ReviewConflictError):
    code = "card_changed"


class DailyLimitReachedError(ReviewConflictError):
    code = "daily_limit_reached"


class ReviewNotOwnedError(LookupError):
    """Another user already recorded a review with this id."""


NEW_CARDS_PER_DAY = 20


@dataclass(frozen=True)
class NewCardQuota:
    zone: ZoneInfo
    limit: int

    def bounds(self, now: datetime) -> tuple[datetime, datetime]:
        aware = now if now.tzinfo is not None else now.replace(tzinfo=UTC)
        today = aware.astimezone(self.zone).date()
        start = datetime.combine(today, time.min, tzinfo=self.zone)
        end = datetime.combine(today + timedelta(days=1), time.min, tzinfo=self.zone)
        return start.astimezone(UTC), end.astimezone(UTC)

    def check(
        self,
        transaction: SqlTransaction | DataApiTransaction,
        user: str,
        now: datetime,
        count: Callable[[str, datetime, datetime], int],
    ) -> None:
        # Only new cards take this lock, after locking their single point. A separate
        # count statement sees the previous holder's commit under READ COMMITTED.
        transaction.execute(
            "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:name, 0))",
            {"name": f"knowledge-new-cards:{user}"},
        )
        if count(user, *self.bounds(now)) >= self.limit:
            raise DailyLimitReachedError("Today's new card limit has been reached. Refresh the review queue.")


DEFAULT_NEW_CARD_QUOTA = NewCardQuota(ZoneInfo("UTC"), NEW_CARDS_PER_DAY)


@dataclass(frozen=True)
class PointState:
    """The columns of a knowledge point that the service recomputes."""

    mastery: int
    mastery_source: MasterySource
    reset_at: datetime | None
    review_step: int
    next_review_at: datetime | None

    @classmethod
    def from_point(cls, point: KnowledgePoint) -> PointState:
        return cls(point.mastery, point.mastery_source, point.reset_at, point.review_step, point.next_review_at)


# Longest definition prefix a list row carries; the full text comes from `get_point`.
DEFINITION_EXCERPT_CHARS = 160


@dataclass(frozen=True)
class PointSummary:
    """One row of the paginated point list: the table columns without answers or the full definition."""

    id: str
    term: str
    kind: KnowledgeKind
    definition_excerpt: str
    mastery: int
    mastery_source: MasterySource
    review_step: int
    next_review_at: datetime | None
    last_answered_at: datetime | None
    updated_at: datetime
    course_id: str | None = None


class PointSort(StrEnum):
    TERM = "term"
    MASTERY = "mastery"
    NEXT_REVIEW = "next_review"
    LAST_ANSWERED = "last_answered"


@dataclass(frozen=True)
class PointQuery:
    """Filter, order and page of a point listing.

    `text` matches the term or definition case-insensitively as a substring; `due_by` keeps points
    whose next review is at or before that instant. `course_id` keeps points in that course;
    `outside_courses`, when given, keeps points with no course or with a course outside the tuple
    (an empty tuple keeps every point). Rows with no value sort last in either direction.
    """

    text: str = ""
    kind: KnowledgeKind | None = None
    min_mastery: int | None = None
    max_mastery: int | None = None
    due_by: datetime | None = None
    updated_after: datetime | None = None
    updated_before: datetime | None = None
    sort: PointSort = PointSort.TERM
    descending: bool = False
    limit: int = 50
    offset: int = 0
    course_id: str | None = None
    outside_courses: tuple[str, ...] | None = None


@dataclass(frozen=True)
class PointPage:
    """A page of summaries and the number of points matching the query in total."""

    points: list[PointSummary]
    total: int


@dataclass(frozen=True)
class PointEdit:
    """The point after a content edit and the change record it wrote; `change_id` is None without a change."""

    point: KnowledgePoint
    change_id: str | None


def like_pattern(text: str) -> str:
    """The ILIKE pattern for a substring match; `\\` escapes `%` and `_` typed by the user."""
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


# Bounds that keep every read well under the Data API's 1 MiB response limit.
EVIDENCE_LIMIT = 200
ANSWER_PAGE_LIMIT = 20
# Term-key lookups per statement during CSV import.
IMPORT_LOOKUP_BATCH = 100
# Points read per statement by `get_points`; full definitions and aliases keep each Data API response small.
POINT_READ_BATCH = 50


@dataclass(frozen=True)
class ReviewRecord:
    """One graded review-session card; `point_id` is None after its point is purged."""

    id: str
    point_id: str | None
    clerk_user_id: str
    grade: Grade
    reviewed_at: datetime
    review_step: int
    next_review_at: datetime | None
    was_new: bool = False


@dataclass(frozen=True)
class PointUpsert:
    """One row of a batch import; `id` is used when the row is new, `None` leaves an existing field
    unchanged and `UNSET` preserves an existing course."""

    id: str
    term: str
    term_key: str
    definition: str
    course_id: str | None | Unset = UNSET
    tags: str | None = None
    kind: KnowledgeKind | None = None


@dataclass(frozen=True)
class ImportCounts:
    """What a batch import wrote; `updated` includes rows brought back from the trash."""

    created: int
    updated: int


@dataclass(frozen=True)
class ImportReceipt:
    """The stored result of a confirmed import, returned when the same confirmation is sent again."""

    import_id: str
    request_digest: str
    result: str
    created_at: datetime


@dataclass(frozen=True)
class ReviewResult:
    """The point after a review and the recorded review; `created` is False for a repeat submission."""

    point: KnowledgePoint
    review: ReviewRecord
    created: bool


@dataclass(frozen=True)
class AnswerSummary:
    """The two fields of an answer that mastery and review scheduling read."""

    answered_at: datetime
    correct: bool


@dataclass(frozen=True)
class AnswerHistory:
    """What `record_answer` hands to the decision: the evidence behind the current mastery.

    `summaries` holds the answers after the point's reset, oldest first, limited to the
    most recent `history_limit`. `restated` tells whether the question being recorded
    (identified by its fingerprint) was already answered correctly since the reset.
    """

    summaries: list[AnswerSummary]
    restated: bool


@dataclass(frozen=True)
class AnswerPage:
    """Answers of one point, oldest first; `truncated` marks that older ones were left out."""

    answers: list[AnswerRecord]
    truncated: bool


class AnswerNotFoundError(LookupError):
    """The point has no answer with that id."""


@dataclass(frozen=True)
class QuestionClose:
    """The quiz question an answer closes, written in the same transaction as the evidence."""

    question_id: str
    settlement: Settlement


Decision = Callable[[KnowledgePoint, AnswerHistory], tuple[AnswerRecord, PointState]]
VoidDecision = Callable[[KnowledgePoint, AnswerHistory], PointState]
ReviewDecision = Callable[[KnowledgePoint], PointState]

# Chooses what a merge does to the relations, from the locked rows; it raises to reject the merge.
MergePlanner = Callable[[LockedRelations], RelationChange]


class KnowledgeStore(Protocol):
    """Every method scopes to `clerk_user_id`: a point the user does not hold, or one in the trash,
    is absent from reads and refused by writes. A write of a point's card fields replaces the writer,
    clearing it when the write has no operation context."""

    def list_points(self, clerk_user_id: str) -> list[KnowledgePoint]:
        """All live points of the user, ordered by term."""
        ...

    def search_points(self, clerk_user_id: str, query: PointQuery) -> PointPage:
        """One page of the user's points matching `query`, with the total number of matches."""
        ...

    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]:
        """Every point of the user with the columns matching needs, ordered by term."""
        ...

    def list_due_points(
        self, clerk_user_id: str, now: datetime, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        """Live points whose review is due at `now`, oldest due first; optionally one course only."""
        ...

    def list_new_points(
        self, clerk_user_id: str, course_id: str | None, limit: int
    ) -> list[KnowledgePoint]:
        """Live points never scheduled for review (`next_review_at` empty), oldest created first."""
        ...

    def term_holders(self, clerk_user_id: str, term_keys: Sequence[str]) -> dict[str, TermHolder]:
        """The user's points holding the given term keys, trashed ones included (at most `IMPORT_LOOKUP_BATCH`)."""
        ...

    def get_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None: ...

    def get_points(
        self, clerk_user_id: str, point_ids: Sequence[str], trashed: bool = False
    ) -> list[KnowledgePoint]:
        """The user's live points with these ids, or their trashed points when `trashed`.

        Points come back in input order; duplicate ids are read once, and ids that are missing or
        belong to another user are skipped. Reads are split into batches of `POINT_READ_BATCH`.
        """
        ...

    def create_point(
        self,
        clerk_user_id: str,
        *,
        term: str,
        term_key: str,
        kind: KnowledgeKind | None,
        definition: str | None,
        aliases: Sequence[str] = (),
        source_url: str | None = None,
        definition_source: str = "user",
        point_id: str | None = None,
        source_task_id: str | None = None,
        course_id: str | None = None,
        tags: str | None = None,
        limit: int | None = None,
        writer: OpContext | None = None,
    ) -> tuple[KnowledgePoint, bool]:
        """Insert a new point for `term_key`, leaving any point that already holds it untouched.

        The rules apply in order:

        1. A live point holding `term_key` with id `point_id` is a retry of the same submission: it is
           returned with `False` and nothing is written. Any other holder, live or in the trash, raises
           `TermTakenError`.
        2. With `limit` given and at least that many live points, raises `PointLimitError`.
        3. Inserts the point under `point_id` (random when `None`) and returns it with `True`. `None`
           takes the default: concept, empty definition, no source note, no course, no tags.
        4. An insert that hits a unique constraint runs the rules once more under a random id, which
           recognizes a concurrent creation of the term and frees a `point_id` held by a renamed
           point. A second failure raises `KnowledgeStoreError`.
        """
        ...

    def update_point(
        self,
        clerk_user_id: str,
        point_id: str,
        *,
        base_version: str,
        term: str | None,
        term_key: str | None,
        kind: KnowledgeKind | None,
        definition: str | None,
        course_id: str | None | Unset = UNSET,
        writer: OpContext | None = None,
    ) -> PointEdit | None:
        """Change the given fields of one point; `None` preserves term, term_key, kind and definition.
        `UNSET` preserves `course_id` and `None` clears it. `term` and `term_key` come together.

        In one transaction, in order:

        1. Locks the live point; returns None when the user has none with `point_id`.
        2. When every given field equals the stored content, returns the point with `change_id=None`
           and writes nothing, so a resend after a lost response gets the same result.
        3. A `version` other than `base_version` raises `StalePointError`.
        4. A new `term_key` held by another point of the user, live or in the trash, raises
           `TermTakenError`, also when the holder appears between the check and the commit.
        5. Writes the fields, the writer and `updated_at`, and records the changed fields as an
           edit of the point; returns the point with the change id.
        """
        ...

    def import_receipt(self, clerk_user_id: str, import_id: str) -> ImportReceipt | None:
        """The receipt stored for one confirmed import of the user, if any."""
        ...

    def import_points(
        self,
        clerk_user_id: str,
        rows: Sequence[PointUpsert],
        *,
        expected: Mapping[str, TermHolder],
        receipt: ImportReceipt | None = None,
        writer: OpContext | None = None,
    ) -> ImportCounts:
        """Import every row in one transaction; any failure leaves none written.

        Rows must have unique `term_key` values; duplicates raise `KnowledgeStoreError`. Inside
        one transaction:

        1. Locks the user's points holding the rows' terms (trash included) in `term_key` order,
           in batches of `IMPORT_LOOKUP_BATCH`, and raises `ImportChangedError` when any holder
           differs from `expected` (`same_holder`: a holder appears where the plan saw none, a
           holder is missing, or its id, term, kind, definition, tags, course or trash state
           differs).
        2. Creates each row whose term no point holds under `row.id`, with `created_at`
           increasing in input order; writes `definition`, `course_id`, `tags`, `kind` and the
           writer to a point that holds the term (`None` keeps the stored tag, kind and definition,
           and `UNSET` keeps the stored course, while a `course_id` of `None` clears it) and brings a
           trashed point back.
        3. With `receipt` given, deletes the user's receipts older than seven days before
           `receipt.created_at` and stores this receipt, also when `rows` is empty.

        A unique constraint conflict from a concurrent creation or receipt insert rolls back and
        raises `ImportChangedError`. Returns `ImportCounts(created, updated)`; restored rows
        count as updated.
        """
        ...

    def delete_point(self, clerk_user_id: str, point_id: str) -> bool:
        """Move one live point of the user to the trash; False when it is missing."""
        ...

    def delete_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Move the user's live points with these ids to the trash; return the moved ids in input order.

        Ids that are not live points of the user are skipped. The row, its answers and its
        relations stay for a restore; the trash purges them after the retention window.
        """
        ...

    def restore_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[str]:
        """Restore the user's trashed points whose deletion is within the retention window.

        Returns the restored ids in input order; ids that are not a restorable trashed point of
        the user are skipped. `updated_at` keeps its stored value.
        """
        ...

    def trashed_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        """The user's point in the trash with this id, whatever its age; None when none has it."""
        ...

    def merge_points(
        self,
        clerk_user_id: str,
        target_id: str,
        source_id: str,
        plan: MergePlanner,
        *,
        adopt_explanation: bool = False,
        writer: OpContext | None = None,
    ) -> PointEdit | None:
        """Fold `source_id` into `target_id` in one transaction and return the target with its change id.

        The user's points are locked, then `plan` runs on the locked relations and the merge is
        recorded before the change it returns is written. The target takes the source's names as
        aliases, the source's answers move to it with their question fingerprints rebased onto it,
        it inherits a missing source note and, if requested, the source's explanation key. The
        source is then deleted. Returns None when either id is not one of the user's points;
        whatever `plan` raises rolls everything back and propagates unchanged.
        """
        ...

    def list_explanation_keys(self, clerk_user_id: str) -> dict[str, str]:
        """Point ids and their file keys for one account, including points in the trash."""
        ...

    def explanation_key(self, clerk_user_id: str, point_id: str) -> str | None:
        """The point's explanation file key, trash included; None when the point is gone."""
        ...

    def get_answer(self, clerk_user_id: str, answer_id: str) -> AnswerRecord | None:
        """The user's answer on a live point, including a voided answer."""
        ...

    def list_answers(self, clerk_user_id: str, point_id: str, limit: int) -> AnswerPage:
        """The newest `limit` answers of one point, oldest first."""
        ...

    def answered_points(self, clerk_user_id: str, point_ids: Collection[str]) -> set[str]:
        """The given points of the user that have a counted answer: not voided and later than the point's reset."""
        ...

    def counted_answers(
        self, clerk_user_id: str, point_ids: Collection[str], limit: int
    ) -> dict[str, list[AnswerRecord]]:
        """The newest `limit` counted answers of each point, oldest first; points without one are left out."""
        ...

    def record_answer(
        self,
        clerk_user_id: str,
        point_id: str,
        fingerprint: str,
        decide: Decision,
        *,
        history_limit: int = EVIDENCE_LIMIT,
        close: QuestionClose | None = None,
    ) -> KnowledgePoint | None:
        """Record one answer under a lock on the point.

        Inside one transaction the store locks the user's point, reads its
        `AnswerHistory` for `fingerprint`, and calls `decide(point, history)`,
        which returns the answer to insert and the recomputed state; both are
        written before commit, so concurrent answers to one point apply one
        after another. Exceptions raised by `decide` roll the transaction back
        and propagate unchanged. Returns the updated point, or None when the
        user has no such point (`decide` is not called).

        `close` names the quiz question behind the answer: the same transaction closes it
        with the new answer's id, and raises `QuestionSettledError` with nothing written
        when it was closed already.
        """
        ...

    def void_answer(
        self,
        clerk_user_id: str,
        point_id: str,
        answer_id: str,
        now: datetime,
        decide: VoidDecision,
        *,
        voided: bool = True,
        history_limit: int = EVIDENCE_LIMIT,
    ) -> tuple[KnowledgePoint, bool] | None:
        """Void one answer, or restore a voided one when `voided` is False, under a lock on the point.

        Sets or clears `voided_at` on the answer and its quiz questions and reads the remaining
        history for `decide(point, history)`; the answer and recomputed state commit together.
        A request whose answer already holds the target state returns `changed=False` without
        calling `decide`. Returns None when the user has no live point with `point_id`; raises
        `AnswerNotFoundError` when the point has no such answer.
        """
        ...

    def record_review(
        self,
        clerk_user_id: str,
        point_id: str,
        review_id: str,
        grade: Grade,
        now: datetime,
        decide: ReviewDecision,
        *,
        quota: NewCardQuota = DEFAULT_NEW_CARD_QUOTA,
    ) -> ReviewResult | None:
        """Record one graded review card under a lock on the point, idempotently by `review_id`.

        When `review_id` already exists for the same user, point and grade, returns that
        recorded review and the current point without calling `decide` (`created=False`).
        Reusing the id for another card or grade raises `ReviewConflictError`; an id another
        user holds raises `ReviewNotOwnedError`. Returns None when the user has no live point
        with `point_id` (`decide` is not called).

        For a fresh submission, `decide` validates the presentation against the locked point.
        New cards then check the user's local-day quota in this transaction before writing.
        """
        ...

    def review_days(self, clerk_user_id: str, since: datetime, tz: str) -> dict[date, int]:
        """Review counts per local calendar day at or after `since`, grouped in `tz`."""
        ...

    def new_cards_introduced(self, clerk_user_id: str, since: datetime, until: datetime) -> int:
        """New cards graded in the half-open interval `[since, until)`; counts reviews marked new."""
        ...

    def change_state(
        self, clerk_user_id: str, point_id: str, decide: ReviewDecision
    ) -> KnowledgePoint | None:
        """Apply the decision under the live point's row lock. A missing point returns None.

        An exception from the decision rolls back the transaction and propagates unchanged.
        """
        ...
