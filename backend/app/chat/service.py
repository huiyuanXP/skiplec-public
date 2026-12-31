"""
Conversation service for managing chat conversations and messages.

Provides CRUD operations for ChatConversation and ChatMessage tables.
"""

import json
from collections.abc import Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from sqlalchemy import Text, and_, case, cast, exists, literal, or_, text
from sqlalchemy import delete as delete_rows
from sqlalchemy.exc import IntegrityError
from sqlalchemy.sql.elements import ColumnElement
from sqlmodel import Session, col, func, select

from app.chat.message_tree import TreeMessage, TreeParentError, plan_inserts
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    ArtifactTrash,
    AuthUser,
    ChatConversation,
    ChatMessage,
    Course,
    NoteFolder,
    NoteSearchDocument,
    NoteTrash,
    TaskJob,
)
from app.persistence import chat as data_api_chat
from app.persistence.chat import (
    UNSET,
    ConversationIdConflictError,
    ConversationRecord,
    ConversationSummary,
    ImportOutsideHistoryError,
    MessageFeedbackTargetError,
    MessageIdConflictError,
    MessageParentError,
    NewMessage,
    attachment_candidate_pairs,
    attachment_ids_in_metadata,
)
from app.shared.document_ownership import PAPER_CHAT_KEY_PREFIX

__all__ = [
    "ConversationIdConflictError",
    "ConversationService",
    "ConversationSummary",
    "ImportOutsideHistoryError",
    "ReferencedAttachmentIds",
    "MAX_CONVERSATIONS_PER_USER",
    "MessageFeedbackTargetError",
    "MessageIdConflictError",
    "MessageParentError",
    "NewMessage",
    "UNSET",
    "conversation_service",
]

# Product convention: each user keeps at most this many live conversations; beyond the cap the least
# recently updated moves into the trash, where it stays restorable for the trash retention window.
MAX_CONVERSATIONS_PER_USER = 50

_MICROSECOND = timedelta(microseconds=1)

_BRANCH_PATH_SQL = """
WITH RECURSIVE ordered AS (
    SELECT id, created_at, parent_id
    FROM chat_messages
    WHERE conversation_id = :conversation_id
      AND clerk_user_id = :clerk_user_id
      AND EXISTS (
          SELECT 1 FROM chat_conversations c
          WHERE c.id = chat_messages.conversation_id
            AND c.deleted_at IS NULL
      )
),
chosen AS (
    SELECT CAST(:leaf_id AS text) AS id
    WHERE CAST(:leaf_id AS text) IS NOT NULL
    UNION ALL
    SELECT leaf.id
    FROM (
        SELECT o.id
        FROM ordered o
        WHERE NOT EXISTS (
            SELECT 1 FROM ordered child WHERE child.parent_id = o.id
        )
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT 1
    ) leaf
    WHERE CAST(:leaf_id AS text) IS NULL
),
path AS (
    SELECT o.id, ARRAY[o.id] AS visited, 0 AS depth
    FROM ordered o
    JOIN chosen c ON c.id = o.id
    UNION ALL
    SELECT parent.id, path.visited || parent.id, path.depth + 1
    FROM path
    JOIN ordered current ON current.id = path.id
    JOIN ordered parent ON parent.id = current.parent_id
    WHERE NOT parent.id = ANY(path.visited)
)
SELECT m.id, m.conversation_id, m.clerk_user_id, m.role, m.content, m.parent_id,
       m.model, m.provider, m.quoted_text, m.extra_metadata,
       m.feedback_rating, m.feedback_reason, m.created_at
FROM path
JOIN chat_messages m ON m.id = path.id
ORDER BY path.depth DESC
""".strip()


def _metadata_value(value):
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None
    return value


def _get_utc_now() -> datetime:
    """Get current UTC time without timezone info for database storage."""
    return datetime.now(UTC).replace(tzinfo=None)


# Pending and unresolved strings are recovery evidence, never document bindings.
_BOUND_NOTE_ID = case((col(ChatConversation.legacy_note_state).is_(None), col(ChatConversation.note_id)))

# A paper's chats stay out of lists and search while the paper's trash marker exists.
_PAPER_TRASHED = exists(
    select(literal(1))
    .select_from(ArtifactTrash)
    .where(
        col(ArtifactTrash.clerk_user_id) == col(ChatConversation.clerk_user_id),
        col(ArtifactTrash.kind) == "paper",
        _BOUND_NOTE_ID == literal(PAPER_CHAT_KEY_PREFIX) + col(ArtifactTrash.item_id),
    )
)


def _record(conversation: ChatConversation) -> ConversationRecord:
    """The persistence-neutral form of an ORM conversation, as the Data API backend returns it."""
    return ConversationRecord(
        id=conversation.id,
        clerk_user_id=conversation.clerk_user_id,
        title=conversation.title,
        note_id=conversation.note_id if conversation.legacy_note_state is None else None,
        model=conversation.model,
        provider=conversation.provider,
        thinking=conversation.thinking,
        created_at=conversation.created_at,
        updated_at=conversation.updated_at,
        resource_scope=conversation.resource_scope,
        custom_instruction=conversation.custom_instruction,
    )


def stamp_messages(messages: Sequence[NewMessage], now: datetime) -> list[NewMessage]:
    """Give each message a creation time no later than `now` and strictly later than the one before it.

    A turn's user and assistant messages arrive together, so strict ordering keeps their order stable.
    """
    stamped: list[NewMessage] = []
    previous: datetime | None = None
    for message in messages:
        created_at = min(message.created_at, now)
        if previous is not None and created_at <= previous:
            created_at = previous + _MICROSECOND
        stamped.append(replace(message, created_at=created_at))
        previous = created_at
    return stamped


REFERENCED_ATTACHMENT_QUERY_BATCH_SIZE = 200


class ReferencedAttachmentIds(set[str]):
    """Attachment ids referenced by messages, with the matching owner/id pairs."""

    def __init__(self, pairs: Sequence[tuple[str, str]]) -> None:
        super().__init__(attachment_id for _owner, attachment_id in pairs)
        self.pairs = frozenset(pairs)


class ConversationService:
    """Service for managing chat conversations and messages."""

    def _get_session(self) -> Session:
        """Create a new database session."""
        return Session(engine)

    @staticmethod
    def _is_data_api_runtime() -> bool:
        return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"

    def _find_conversation(
        self,
        session: Session,
        conversation_id: str,
        clerk_user_id: str,
    ) -> ChatConversation | None:
        """Find a conversation of the user that is not in the trash."""
        stmt = select(ChatConversation).where(
            ChatConversation.id == conversation_id,
            ChatConversation.clerk_user_id == clerk_user_id,
            col(ChatConversation.deleted_at).is_(None),
        )
        return session.exec(stmt).first()

    def _build_message_query(
        self,
        conversation_id: str,
        clerk_user_id: str,
        role: str | None = None,
    ):
        """Build base query for messages with optional role filter."""
        conditions: list[ColumnElement[bool]] = [
            col(ChatMessage.conversation_id) == conversation_id,
            col(ChatMessage.clerk_user_id) == clerk_user_id,
            # A conversation in the trash is gone for every reader, messages included.
            exists().where(
                col(ChatConversation.id) == ChatMessage.conversation_id,
                col(ChatConversation.deleted_at).is_(None),
            ),
        ]

        if role:
            conditions.append(col(ChatMessage.role) == role)
        return select(ChatMessage).where(*conditions)

    def create_conversation(
        self,
        clerk_user_id: str,
        title: str = "New Chat",
        note_id: str | None = None,
        model: str | None = None,
        messages: Sequence[NewMessage] = (),
        rebuild: bool = False,
        *,
        provider: str | None = None,
        thinking: str | None = None,
        resource_scope: dict | None = None,
        custom_instruction: str | None = None,
        import_id: str | None = None,
        import_last_message_at: datetime | None = None,
    ):
        """Create a conversation holding `messages`, then evict the user's oldest beyond the cap.

        A rebuild keeps the first message's date for `created_at` and every message timestamp, while its
        activity time is the current clock so the recreated conversation stays above the cap.
        """
        now = _get_utc_now()
        stamped = stamp_messages(messages, now)
        updated_at = now if rebuild else (stamped[-1].created_at if stamped else now)
        # Rank a multi-batch import by the entire history before the first eviction.
        # Both stores keep this timestamp when earlier batches arrive on append.
        if import_id and import_last_message_at is not None:
            latest = import_last_message_at
            if latest.tzinfo is not None:
                latest = latest.astimezone(UTC).replace(tzinfo=None)
            updated_at = max(updated_at, min(latest, now))
        created_at = stamped[0].created_at if stamped else now
        if self._is_data_api_runtime():
            return data_api_chat.create_conversation(
                clerk_user_id,
                title,
                note_id,
                model=model,
                provider=provider,
                thinking=thinking,
                created_at=created_at,
                updated_at=updated_at,
                messages=stamped,
                keep=MAX_CONVERSATIONS_PER_USER,
                resource_scope=resource_scope,
                custom_instruction=custom_instruction,
                import_id=import_id,
            )
        with self._get_session() as session:
            conversation = ChatConversation(
                id=import_id or str(uuid4()),
                clerk_user_id=clerk_user_id,
                title=title[:256],
                note_id=note_id,
                model=model,
                provider=provider or None,
                thinking=thinking or None,
                resource_scope=resource_scope,
                custom_instruction=custom_instruction,
                created_at=created_at,
                updated_at=updated_at,
            )
            session.add(conversation)
            try:
                session.flush()
            except IntegrityError as exc:
                if import_id and getattr(exc.orig, "pgcode", None) == "23505":
                    raise ConversationIdConflictError() from exc
                raise
            self._insert_messages(session, conversation.id, clerk_user_id, stamped)
            self._evict_beyond_cap(session, clerk_user_id)
            if import_id and conversation.deleted_at is not None:
                # Roll back the first batch so a later retry can reuse its reserved id.
                raise ImportOutsideHistoryError()
            session.commit()
            session.refresh(conversation)
            return conversation

    @staticmethod
    def _evict_beyond_cap(session: Session, clerk_user_id: str) -> None:
        """Move the user's least recently updated conversations beyond the cap into the trash."""
        evicted = session.exec(
            select(ChatConversation.id)
            .where(
                ChatConversation.clerk_user_id == clerk_user_id,
                col(ChatConversation.deleted_at).is_(None),
                ~_PAPER_TRASHED,
            )
            .order_by(col(ChatConversation.updated_at).desc(), col(ChatConversation.id).desc())
            .offset(MAX_CONVERSATIONS_PER_USER)
        ).all()
        if not evicted:
            return
        moved_at = _get_utc_now()
        for conversation in session.exec(select(ChatConversation).where(col(ChatConversation.id).in_(evicted))).all():
            conversation.deleted_at = moved_at
            session.add(conversation)

    @staticmethod
    def _insert_messages(
        session: Session,
        conversation_id: str,
        clerk_user_id: str,
        messages: Sequence[NewMessage],
    ):
        """Insert `messages` that are new to this conversation; replays of stored ids are skipped."""
        if not messages:
            return None
        owners = session.exec(
            select(ChatMessage.id, ChatMessage.conversation_id).where(
                col(ChatMessage.id).in_([message.id for message in messages])
            )
        ).all()
        stored = {message_id for message_id, owner in owners if owner == conversation_id}
        if len(stored) != len(owners):
            raise MessageIdConflictError("A message id belongs to another conversation")
        existing_rows = session.exec(
            select(ChatMessage.id, ChatMessage.parent_id, ChatMessage.created_at).where(
                ChatMessage.conversation_id == conversation_id
            )
        ).all()
        existing = [
            TreeMessage(id=message_id, parent_id=parent_id, created_at=created_at)
            for message_id, parent_id, created_at in existing_rows
        ]
        try:
            plan = plan_inserts(
                existing,
                [(message.id, message.parent_id, message.parent_specified, message.created_at) for message in messages],
            )
        except TreeParentError as exc:
            raise MessageParentError(str(exc)) from None
        by_id = {message.id: message for message in messages}
        for planned in plan.messages:
            message = by_id[planned.id]
            session.add(
                ChatMessage(
                    id=message.id,
                    conversation_id=conversation_id,
                    clerk_user_id=clerk_user_id,
                    role=message.role,
                    content=message.content,
                    parent_id=planned.parent_id,
                    model=message.model,
                    provider=message.provider,
                    quoted_text=message.quoted_text,
                    extra_metadata=message.extra_metadata or {},
                    created_at=planned.created_at,
                )
            )
        session.flush()
        return plan

    def append_messages(
        self,
        conversation_id: str,
        clerk_user_id: str,
        messages: Sequence[NewMessage],
        title: str | None = None,
        model: str | None = None,
        replace_from: str | None = None,
        *,
        provider: str | None = None,
        thinking: str | None = None,
    ) -> ConversationSummary | None:
        """Append a finished turn to an owned conversation; `replace_from` drops that message and its descendants."""
        now = _get_utc_now()
        stamped = stamp_messages(messages, now)
        updated_at = stamped[-1].created_at if stamped else now
        if self._is_data_api_runtime():
            return data_api_chat.append_messages(
                conversation_id,
                clerk_user_id,
                stamped,
                updated_at=updated_at,
                title=title,
                model=model,
                provider=provider,
                thinking=thinking,
                replace_from=replace_from,
            )
        with self._get_session() as session:
            conversation = self._find_conversation(session, conversation_id, clerk_user_id)
            if not conversation:
                return None
            if title is not None:
                conversation.title = title[:256]
            if model is not None:
                conversation.model = model
                conversation.provider = provider or None
                conversation.thinking = thinking or None
            # Recency follows message activity, and a client clock running behind never moves it back.
            conversation.updated_at = max(conversation.updated_at, updated_at)
            session.add(conversation)
            if replace_from is not None:
                rows = session.exec(select(ChatMessage).where(ChatMessage.conversation_id == conversation_id)).all()
                anchor = next((row for row in rows if row.id == replace_from), None)
                if anchor is not None:
                    doomed = {anchor.id}
                    changed = True
                    while changed:
                        changed = False
                        for row in rows:
                            if row.parent_id in doomed and row.id not in doomed:
                                doomed.add(row.id)
                                changed = True
                    for message in (row for row in rows if row.id in doomed):
                        session.delete(message)
                    session.flush()
            plan = self._insert_messages(session, conversation_id, clerk_user_id, stamped)
            if plan is not None and plan.latest_created_at is not None:
                conversation.updated_at = max(conversation.updated_at, plan.latest_created_at)
                session.add(conversation)
            count = session.exec(
                select(func.count()).select_from(ChatMessage).where(ChatMessage.conversation_id == conversation_id)
            ).one()
            session.commit()
            session.refresh(conversation)
            return ConversationSummary(_record(conversation), count)

    def get_conversation(self, conversation_id: str, clerk_user_id: str):
        """Get a conversation by ID, verifying user ownership."""
        if self._is_data_api_runtime():
            return data_api_chat.get_conversation(conversation_id, clerk_user_id)
        with self._get_session() as session:
            conversation = self._find_conversation(session, conversation_id, clerk_user_id)
            return _record(conversation) if conversation else None

    def list_conversations(
        self,
        clerk_user_id: str,
        limit: int = MAX_CONVERSATIONS_PER_USER,
        note_id: str | None = None,
        offset: int = 0,
    ) -> list[ConversationSummary]:
        """List a user's conversations, most recently updated first, each with its message count."""
        if self._is_data_api_runtime():
            return data_api_chat.list_conversations(clerk_user_id, limit, note_id=note_id, offset=offset)
        with self._get_session() as session:
            message_count = (
                select(func.count())
                .select_from(ChatMessage)
                .where(ChatMessage.conversation_id == ChatConversation.id)
                .correlate(ChatConversation)
                .scalar_subquery()
            )
            stmt = select(ChatConversation, message_count).where(
                ChatConversation.clerk_user_id == clerk_user_id,
                col(ChatConversation.deleted_at).is_(None),
                ~_PAPER_TRASHED,
            )
            if note_id is not None:
                stmt = stmt.where(_BOUND_NOTE_ID == note_id)
            stmt = (
                stmt.order_by(col(ChatConversation.updated_at).desc(), col(ChatConversation.id).desc())
                .offset(offset)
                .limit(limit)
            )
            return [
                ConversationSummary(_record(conversation), count) for conversation, count in session.exec(stmt).all()
            ]

    def search_conversations(
        self, clerk_user_id: str, filters: data_api_chat.ConversationSearch
    ) -> list[ConversationSummary]:
        """Find the caller's conversations by title and container, newest activity first.

        The title is the only conversation text the search reads, so no message is loaded
        per hit. A conversation whose note or paper is in the trash stays out: it has no place to open.
        """
        if self._is_data_api_runtime():
            return data_api_chat.search_conversations(clerk_user_id, filters)

        note_id = _BOUND_NOTE_ID
        pure_live = (
            select(col(NoteSearchDocument.task_id))
            .where(
                col(NoteSearchDocument.username) == filters.username,
                col(NoteSearchDocument.deleted).is_(False),
                col(NoteSearchDocument.task_id) == note_id,
            )
            .correlate(ChatConversation)
            .scalar_subquery()
        )
        task_exact = (
            select(col(TaskJob.id))
            .where(col(TaskJob.clerk_user_id) == clerk_user_id, col(TaskJob.id) == note_id)
            .correlate(ChatConversation)
            .scalar_subquery()
        )
        folder_exact = (
            select(col(TaskJob.short_id))
            .where(col(TaskJob.clerk_user_id) == clerk_user_id, col(TaskJob.short_id) == note_id)
            .limit(1)
            .correlate(ChatConversation)
            .scalar_subquery()
        )
        trash_exact = (
            select(col(NoteTrash.task_id))
            .where(col(NoteTrash.clerk_user_id) == clerk_user_id, col(NoteTrash.task_id) == note_id)
            .correlate(ChatConversation)
            .scalar_subquery()
        )
        resolved = func.coalesce(pure_live, task_exact, folder_exact, trash_exact)
        trashed_note = (
            select(col(NoteTrash.task_id))
            .where(col(NoteTrash.clerk_user_id) == clerk_user_id, col(NoteTrash.task_id) == resolved)
            .correlate(ChatConversation)
            .exists()
        )
        conditions: list[ColumnElement[bool]] = [
            col(ChatConversation.clerk_user_id) == clerk_user_id,
            col(ChatConversation.deleted_at).is_(None),
            ~trashed_note,
            ~_PAPER_TRASHED,
        ]
        if filters.pattern:
            # LOWER on both sides folds the term and the title with one database implementation.
            conditions.append(
                func.lower(col(ChatConversation.title)).like(func.lower(literal(filters.pattern)), escape="!")
            )
        if filters.anchor_task_id is not None:
            # The note anchor filters by the same resolved task the attribution uses, so every
            # stored id form of that note matches - a pure id, the current composite, and the
            # composites of names the note had before a rename or before the index saw it.
            conditions.append(resolved == literal(filters.anchor_task_id))
        if filters.note_paper_forms:
            conditions.append(note_id.in_(filters.note_paper_forms))
        # A container only counts while it is live; a trashed one reads as uncategorized.
        # A paper chat follows the paper's own course or folder instead of a task row.
        course_column = col(TaskJob.course_id)
        for column, table, value, papers in (
            (course_column, Course, filters.course_id, filters.paper_courses),
            (col(TaskJob.folder_id), NoteFolder, filters.folder_id, filters.paper_folders),
        ):
            if value is None:
                continue
            live = (
                select(col(table.id))
                .where(
                    col(table.id) == column,
                    col(table.clerk_user_id) == clerk_user_id,
                    col(table.deleted_at).is_(None),
                )
                .correlate(TaskJob)
                .exists()
            )
            in_container = (
                select(col(TaskJob.id))
                .where(
                    col(TaskJob.clerk_user_id) == clerk_user_id,
                    col(TaskJob.id) == resolved,
                    column.is_not(None) if value == "" else column == value,
                    live,
                )
                .correlate(ChatConversation)
                .exists()
            )
            if value == "":
                condition = or_(resolved.is_(None), ~in_container)
                if papers.contained:
                    condition = and_(
                        condition,
                        or_(note_id.is_(None), note_id.not_in(papers.contained)),
                    )
                conditions.append(condition)
            else:
                condition = in_container
                if papers.matching:
                    condition = or_(condition, note_id.in_(papers.matching))
                conditions.append(condition)
        if filters.updated_after is not None:
            conditions.append(col(ChatConversation.updated_at) >= filters.updated_after)
        if filters.updated_before is not None:
            conditions.append(col(ChatConversation.updated_at) < filters.updated_before)
        message_count = (
            select(func.count())
            .select_from(ChatMessage)
            .where(col(ChatMessage.conversation_id) == col(ChatConversation.id))
            .correlate(ChatConversation)
            .scalar_subquery()
        )
        stmt = (
            select(ChatConversation, message_count, resolved.is_not(None), resolved)
            .where(*conditions)
            .order_by(col(ChatConversation.updated_at).desc(), col(ChatConversation.id).desc())
            .offset(filters.offset)
            .limit(filters.limit + 1)
        )
        with self._get_session() as session:
            return [
                ConversationSummary(
                    _record(conversation),
                    count,
                    note_task_exists=bool(task_row),
                    note_task_id=str(task_id) if task_id is not None else None,
                )
                for conversation, count, task_row, task_id in session.exec(stmt).all()
            ]

    def update_conversation(
        self,
        conversation_id: str,
        clerk_user_id: str,
        title: str | None = None,
        model: str | None = None,
        *,
        provider: str | None = None,
        thinking: str | None = None,
        resource_scope=UNSET,
        custom_instruction=UNSET,
    ):
        """Change a conversation's fields; `None` leaves title/model alone, `UNSET` leaves scope/instruction alone."""
        if self._is_data_api_runtime():
            return data_api_chat.update_conversation(
                conversation_id,
                clerk_user_id,
                title=title,
                model=model,
                provider=provider,
                thinking=thinking,
                resource_scope=resource_scope,
                custom_instruction=custom_instruction,
            )
        with self._get_session() as session:
            conversation = self._find_conversation(session, conversation_id, clerk_user_id)
            if not conversation:
                return None
            if title is not None:
                conversation.title = title[:256]
            if model is not None:
                conversation.model = model
                conversation.provider = provider or None
                conversation.thinking = thinking or None
            if resource_scope is not UNSET:
                conversation.resource_scope = resource_scope
            if custom_instruction is not UNSET:
                conversation.custom_instruction = custom_instruction
            session.add(conversation)
            session.commit()
            session.refresh(conversation)
            return _record(conversation)

    def update_title(
        self,
        conversation_id: str,
        clerk_user_id: str,
        title: str,
    ):
        """Update a conversation's title."""
        return self.update_conversation(conversation_id, clerk_user_id, title=title)

    def delete_note_conversations(self, clerk_user_id: str, note_id: str) -> int:
        """Delete every conversation about `note_id`, trashed ones included, when the note is purged."""
        if self._is_data_api_runtime():
            return data_api_chat.delete_note_conversations(clerk_user_id, note_id)
        with self._get_session() as session:
            ids = list(
                session.exec(
                    select(ChatConversation.id).where(
                        ChatConversation.clerk_user_id == clerk_user_id,
                        _BOUND_NOTE_ID == note_id,
                    )
                ).all()
            )
            if not ids:
                return 0
            session.execute(delete_rows(ChatMessage).where(col(ChatMessage.conversation_id).in_(ids)))
            session.execute(delete_rows(ChatConversation).where(col(ChatConversation.id).in_(ids)))
            session.commit()
            return len(ids)

    def conversation_attachment_ids(self, conversation_id: str, clerk_user_id: str) -> set[str]:
        """Attachment ids referenced by any message of one conversation, trashed ones included."""
        if self._is_data_api_runtime():
            return data_api_chat.conversation_attachment_ids(conversation_id, clerk_user_id)
        with self._get_session() as session:
            rows = session.exec(
                select(ChatMessage.extra_metadata).where(
                    ChatMessage.conversation_id == conversation_id,
                    ChatMessage.clerk_user_id == clerk_user_id,
                    col(ChatMessage.extra_metadata).is_not(None),
                )
            ).all()
        ids: set[str] = set()
        for metadata in rows:
            ids.update(attachment_ids_in_metadata(_metadata_value(metadata)))
        return ids

    def note_conversation_attachment_ids(self, clerk_user_id: str, note_id: str) -> set[str]:
        """Attachment ids referenced by every conversation about a note, trashed ones included."""
        if self._is_data_api_runtime():
            return data_api_chat.note_conversation_attachment_ids(clerk_user_id, note_id)
        with self._get_session() as session:
            rows = session.exec(
                select(ChatMessage.extra_metadata)
                .join(
                    ChatConversation,
                    and_(
                        col(ChatConversation.id) == col(ChatMessage.conversation_id),
                        col(ChatConversation.clerk_user_id) == col(ChatMessage.clerk_user_id),
                    ),
                )
                .where(
                    ChatMessage.clerk_user_id == clerk_user_id,
                    _BOUND_NOTE_ID == note_id,
                    col(ChatMessage.extra_metadata).is_not(None),
                )
            ).all()
        ids: set[str] = set()
        for metadata in rows:
            ids.update(attachment_ids_in_metadata(_metadata_value(metadata)))
        return ids

    def referenced_attachment_ids(
        self,
        clerk_user_id: str | Sequence[tuple[str, str]] | None = None,
        attachment_ids: Sequence[str] | None = None,
        *,
        exclude_trashed: bool = False,
    ) -> ReferencedAttachmentIds:
        """Attachment ids among the candidates referenced by messages of their owners.

        Candidate pairs are queried in bounded batches so each Data API request sends one
        JSON parameter and each SQLAlchemy statement stays under the LIKE-condition cap.
        With `exclude_trashed`, only live conversations whose bound note or paper is
        also live contribute references.
        """
        pairs = attachment_candidate_pairs(clerk_user_id, attachment_ids)
        if not pairs:
            return ReferencedAttachmentIds([])
        lookup = (
            data_api_chat.referenced_attachment_pairs
            if self._is_data_api_runtime()
            else self._referenced_attachment_pairs_sqlalchemy
        )
        matched: set[tuple[str, str]] = set()
        for start in range(0, len(pairs), REFERENCED_ATTACHMENT_QUERY_BATCH_SIZE):
            batch = pairs[start : start + REFERENCED_ATTACHMENT_QUERY_BATCH_SIZE]
            matched.update(lookup(batch, exclude_trashed=exclude_trashed))
        return ReferencedAttachmentIds(sorted(matched))

    def _referenced_attachment_pairs_sqlalchemy(
        self,
        candidates: Sequence[tuple[str, str]],
        *,
        exclude_trashed: bool = False,
    ) -> set[tuple[str, str]]:
        ids_by_owner: dict[str, set[str]] = {}
        for owner, attachment_id in candidates:
            ids_by_owner.setdefault(owner, set()).add(attachment_id)
        conditions: list[ColumnElement[bool]] = []
        for owner, ids in sorted(ids_by_owner.items()):
            patterns = []
            for attachment_id in sorted(ids):
                escaped = attachment_id.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                patterns.append(cast(ChatMessage.extra_metadata, Text).like(f"%{escaped}%", escape="\\"))
            conditions.append(
                and_(
                    col(ChatMessage.clerk_user_id) == owner,
                    col(ChatMessage.extra_metadata).is_not(None),
                    or_(*patterns),
                )
            )
        statement = select(col(ChatMessage.clerk_user_id), col(ChatMessage.extra_metadata)).where(or_(*conditions))
        if exclude_trashed:
            trashed_note = (
                select(col(NoteTrash.task_id))
                .where(
                    col(NoteTrash.clerk_user_id) == col(ChatConversation.clerk_user_id),
                    col(NoteTrash.task_id) == _BOUND_NOTE_ID,
                )
                .exists()
            )
            statement = statement.join(
                ChatConversation,
                and_(
                    col(ChatConversation.id) == col(ChatMessage.conversation_id),
                    col(ChatConversation.clerk_user_id) == col(ChatMessage.clerk_user_id),
                ),
            ).where(col(ChatConversation.deleted_at).is_(None), ~trashed_note, ~_PAPER_TRASHED)
        with self._get_session() as session:
            rows = session.exec(statement).all()
        referenced: set[tuple[str, str]] = set()
        for owner_value, metadata_value in rows:
            owner = str(owner_value)
            candidate_ids = ids_by_owner.get(owner, set())
            if not candidate_ids:
                continue
            for attachment_id in attachment_ids_in_metadata(_metadata_value(metadata_value)) & candidate_ids:
                referenced.add((owner, attachment_id))
        return referenced

    def list_storage_owners(self) -> list[tuple[str, str]]:
        """Every account's (clerk user id, storage owner username) pair."""
        if self._is_data_api_runtime():
            return data_api_chat.list_storage_owners()
        with self._get_session() as session:
            rows = session.exec(select(AuthUser.clerk_user_id, AuthUser.username)).all()
        return [(str(row[0]), str(row[1])) for row in rows if row[0] and row[1]]

    def add_message(
        self,
        conversation_id: str,
        clerk_user_id: str,
        role: str,
        content: str,
        model: str | None = None,
        provider: str | None = None,
        quoted_text: str | None = None,
        metadata: dict | None = None,
    ):
        """Add a message to a conversation and update conversation timestamp."""
        if self._is_data_api_runtime():
            return data_api_chat.add_message(
                conversation_id=conversation_id,
                clerk_user_id=clerk_user_id,
                role=role,
                content=content,
                model=model,
                provider=provider,
                quoted_text=quoted_text,
                extra_metadata=metadata,
            )
        with self._get_session() as session:
            now = _get_utc_now()
            message_id = str(uuid4())
            conversation = self._find_conversation(session, conversation_id, clerk_user_id)
            if conversation:
                conversation.updated_at = now
                session.add(conversation)
            plan = self._insert_messages(
                session,
                conversation_id,
                clerk_user_id,
                [
                    NewMessage(
                        id=message_id,
                        role=role,
                        content=content,
                        created_at=now,
                        model=model,
                        provider=provider,
                        quoted_text=quoted_text,
                        extra_metadata=metadata,
                        parent_specified=False,
                    )
                ],
            )
            if conversation and plan is not None and plan.latest_created_at is not None:
                conversation.updated_at = max(conversation.updated_at, plan.latest_created_at)
                session.add(conversation)
            session.commit()
            message = session.get(ChatMessage, message_id)
            if message is None:
                raise MessageParentError("A chat message could not be stored")
            return message

    def get_messages(self, conversation_id: str, clerk_user_id: str, limit: int | None = None):
        """Get a conversation's messages, oldest first; a `limit` keeps only the latest ones."""
        if self._is_data_api_runtime():
            return data_api_chat.get_messages(conversation_id, clerk_user_id, limit)
        with self._get_session() as session:
            if limit is None:
                stmt = self._build_message_query(conversation_id, clerk_user_id).order_by(
                    col(ChatMessage.created_at).asc(), col(ChatMessage.id).asc()
                )
                return list(session.exec(stmt).all())
            stmt = (
                self._build_message_query(conversation_id, clerk_user_id)
                .order_by(col(ChatMessage.created_at).desc(), col(ChatMessage.id).desc())
                .limit(limit)
            )
            return list(reversed(session.exec(stmt).all()))

    def get_branch_messages(self, conversation_id: str, clerk_user_id: str, leaf_id: str | None = None):
        """Get the messages from the root to `leaf_id` (or the newest leaf when None), oldest first."""
        if self._is_data_api_runtime():
            return data_api_chat.get_branch_messages(conversation_id, clerk_user_id, leaf_id)
        with self._get_session() as session:
            rows = session.execute(
                text(_BRANCH_PATH_SQL),
                {
                    "conversation_id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                    "leaf_id": leaf_id,
                },
            ).mappings()
            return [
                ChatMessage(
                    id=row["id"],
                    conversation_id=row["conversation_id"],
                    clerk_user_id=row["clerk_user_id"],
                    role=row["role"],
                    content=row["content"],
                    parent_id=row["parent_id"],
                    model=row["model"],
                    provider=row["provider"],
                    quoted_text=row["quoted_text"],
                    extra_metadata=_metadata_value(row["extra_metadata"]),
                    feedback_rating=row["feedback_rating"],
                    feedback_reason=row["feedback_reason"],
                    created_at=row["created_at"],
                )
                for row in rows
            ]

    def get_message_count(self, conversation_id: str, clerk_user_id: str) -> int:
        """Get the number of messages in a conversation."""
        if self._is_data_api_runtime():
            return data_api_chat.get_message_count(conversation_id, clerk_user_id)
        with self._get_session() as session:
            stmt = self._build_message_query(conversation_id, clerk_user_id)
            return session.exec(select(func.count()).select_from(stmt.subquery())).one()

    def is_first_user_message(self, conversation_id: str, clerk_user_id: str) -> bool:
        """Check if a conversation has no user messages yet (for auto-title generation)."""
        if self._is_data_api_runtime():
            return data_api_chat.is_first_user_message(conversation_id, clerk_user_id)
        with self._get_session() as session:
            stmt = self._build_message_query(conversation_id, clerk_user_id, role="user").limit(1)
            return session.exec(stmt).first() is None

    def set_message_feedback(
        self,
        conversation_id: str,
        message_id: str,
        clerk_user_id: str,
        *,
        rating: str | None,
        reason: str | None = None,
    ):
        """Set (`up`/`down`) or clear (`None`) the feedback of an owned assistant message."""
        if self._is_data_api_runtime():
            return data_api_chat.set_message_feedback(
                conversation_id,
                message_id,
                clerk_user_id,
                rating=rating,
                reason=reason,
            )
        with self._get_session() as session:
            stmt = self._build_message_query(conversation_id, clerk_user_id).where(ChatMessage.id == message_id)
            message = session.exec(stmt).first()
            if not message:
                return None
            if message.role != "assistant":
                raise MessageFeedbackTargetError("Feedback is only stored on assistant messages")
            message.feedback_rating = rating
            message.feedback_reason = reason if rating is not None else None
            session.add(message)
            session.commit()
            session.refresh(message)
            return message


# Singleton instance
conversation_service = ConversationService()
