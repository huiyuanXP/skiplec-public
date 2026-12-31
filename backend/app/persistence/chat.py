"""RDS Data API repository for chat conversations and messages."""

from __future__ import annotations

import json
import os
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import cache
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.chat.message_tree import TreeMessage, TreeParentError, plan_inserts
from app.persistence.data_api import DataApiDatabase, DataApiResponseTooLargeError
from app.shared.document_ownership import PAPER_CHAT_KEY_PREFIX


class ChatStoreError(RuntimeError):
    """A chat persistence operation failed."""


class MessageIdConflictError(ChatStoreError):
    """A message id is already used by another conversation."""


class ConversationIdConflictError(ChatStoreError):
    """The import's reserved conversation id already exists."""


class ImportOutsideHistoryError(ChatStoreError):
    """The import would be evicted before the browser could finish uploading it."""


class MessageParentError(ChatStoreError):
    """A message names a parent that is not an earlier message of the same conversation."""


class ReplyReplacedError(ChatStoreError):
    """A retry targets a reply that is gone, has children, or is not stopped or failed."""


class MessageFeedbackTargetError(ChatStoreError):
    """Feedback is only stored on assistant messages."""


@dataclass(frozen=True)
class ConversationRecord:
    id: str
    clerk_user_id: str
    title: str
    note_id: str | None
    model: str | None
    provider: str | None
    thinking: str | None
    created_at: datetime
    updated_at: datetime
    resource_scope: dict | None = None
    custom_instruction: str | None = None


# Marks a field omitted from a partial update; explicit None clears it.
UNSET = object()


@dataclass(frozen=True)
class ConversationSummary:
    """A conversation with its message count, as listed in the history."""

    conversation: ConversationRecord
    message_count: int
    # Search results identify a live navigation target within this account.
    note_task_exists: bool = True
    note_task_id: str | None = None


def title_pattern(term: str) -> str:
    """The ``LIKE`` pattern matching a title substring, escaped with ``!``.

    The caller applies ``LOWER`` to both sides in SQL, so one database implementation
    folds the term and the title identically: a chat is found by its own title even for
    scripts such as ΣΟΣ or İstatistik, where a Python fold and the database fold disagree.
    """
    escaped = term.replace("!", "!!").replace("%", "!%").replace("_", "!_")
    return f"%{escaped}%"


@dataclass(frozen=True)
class ContainerPapers:
    """Stored paper chat id forms behind one container filter.

    `matching` is the forms of papers inside the requested course or folder, so a chat that
    belongs to one of those papers matches the filter; `contained` is the forms of every
    paper that has any course or folder, so an uncategorized filter leaves them out.
    """

    matching: tuple[str, ...] = ()
    contained: tuple[str, ...] = ()


@dataclass(frozen=True)
class ConversationSearch:
    """Filters for a conversation search, shared by the SQLAlchemy and Data API paths.

    `pattern` is a prepared `LIKE` pattern for the lowered title, empty when the search has
    no title term; `username` is the note projection owner whose real (task_id, file_name)
    pairs resolve stored note ids; a note-scoped search filters by `anchor_task_id`, the
    same resolved task the attribution rule produces, so every stored id form of that note
    matches; `note_paper_forms` holds the canonical paper key for a paper anchor;
    `paper_courses` and `paper_folders` carry the paper chat forms for the course and folder
    filters; `course_id` and `folder_id` narrow by the container of the conversation's note,
    where the empty string means uncategorized; the time bounds are naive UTC and half-open.
    """

    pattern: str = ""
    username: str = ""
    anchor_task_id: str | None = None
    note_paper_forms: tuple[str, ...] = ()
    paper_courses: ContainerPapers = ContainerPapers()
    paper_folders: ContainerPapers = ContainerPapers()
    course_id: str | None = None
    folder_id: str | None = None
    updated_after: datetime | None = None
    updated_before: datetime | None = None
    limit: int = 5
    offset: int = 0


@dataclass(frozen=True)
class NewMessage:
    """A message to append; `created_at` already orders it after the messages before it."""

    id: str
    role: str
    content: str
    created_at: datetime
    model: str | None = None
    provider: str | None = None
    quoted_text: str | None = None
    extra_metadata: dict | None = None
    parent_id: str | None = None
    # True when the client sent `parent_id` (including an explicit null root); omitted legacy messages
    # without a parent join the timeline after the latest message.
    parent_specified: bool = False


@dataclass(frozen=True)
class MessageRecord:
    id: str
    conversation_id: str
    clerk_user_id: str
    role: str
    content: str
    model: str | None
    provider: str | None
    quoted_text: str | None
    extra_metadata: dict | None
    created_at: datetime
    parent_id: str | None = None
    feedback_rating: str | None = None
    feedback_reason: str | None = None


_CONVERSATION_COLUMNS = """
id,
clerk_user_id,
title,
CASE WHEN legacy_note_state IS NULL THEN note_id END AS note_id,
model,
provider,
thinking,
resource_scope,
custom_instruction,
created_at,
updated_at
""".strip()

_MESSAGE_COLUMNS = """
id,
conversation_id,
clerk_user_id,
role,
content,
parent_id,
model,
provider,
quoted_text,
extra_metadata,
feedback_rating,
feedback_reason,
created_at
""".strip()

_INSERT_CONVERSATION_SQL = f"""
INSERT INTO chat_conversations (
    id,
    clerk_user_id,
    title,
    note_id,
    model,
    provider,
    thinking,
    resource_scope,
    custom_instruction,
    created_at,
    updated_at
)
VALUES (
    CAST(:id AS text),
    :clerk_user_id,
    :title,
    CAST(:note_id AS text),
    :model,
    NULLIF(CAST(:provider AS text), ''),
    NULLIF(CAST(:thinking AS text), ''),
    CAST(:resource_scope AS jsonb),
    CAST(:custom_instruction AS text),
    CAST(:created_at AS timestamptz),
    CAST(:updated_at AS timestamptz)
)
ON CONFLICT (id) DO NOTHING
RETURNING {_CONVERSATION_COLUMNS}
""".strip()

_SELECT_CONVERSATION_SQL = f"""
SELECT {_CONVERSATION_COLUMNS}
FROM chat_conversations
WHERE id = CAST(:id AS text)
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
""".strip()

# Project the same ownership boundary for the title, container, trash and paper filters.
_VISIBLE_CONVERSATIONS = f"(SELECT {_CONVERSATION_COLUMNS}, deleted_at FROM chat_conversations)"

# A paper's chats stay out of lists, search and the per-user cap while the paper's trash marker exists.
_PAPER_TRASH_FILTER_SQL = f"""NOT EXISTS (
    SELECT 1 FROM artifact_trash p
    WHERE p.clerk_user_id = c.clerk_user_id
      AND p.kind = 'paper'
      AND c.note_id = '{PAPER_CHAT_KEY_PREFIX}' || p.item_id
)"""

# Keeps the `:keep` most recently updated live conversations of the user and moves the rest into the
# trash, where the messages wait for its purge. A conversation already in the trash never evicts a
# live one, and a paper's chats keep their place while the paper is in the trash.
_EVICT_CONVERSATIONS_SQL = f"""
UPDATE chat_conversations
SET deleted_at = CURRENT_TIMESTAMP
WHERE clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
  AND id IN (
      SELECT c.id
      FROM chat_conversations c
      WHERE c.clerk_user_id = :clerk_user_id
        AND c.deleted_at IS NULL
        AND {_PAPER_TRASH_FILTER_SQL}
      ORDER BY c.updated_at DESC, c.id DESC
      OFFSET :keep
  )
RETURNING id
""".strip()

_LIST_COLUMNS = """
c.id,
c.clerk_user_id,
c.title,
c.note_id,
c.model,
c.provider,
c.thinking,
c.resource_scope,
c.custom_instruction,
c.created_at,
c.updated_at,
(SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS message_count
""".strip()

_LIST_CONVERSATIONS_SQL = f"""
SELECT {_LIST_COLUMNS}
FROM {_VISIBLE_CONVERSATIONS} c
WHERE c.clerk_user_id = :clerk_user_id
  AND c.deleted_at IS NULL
  AND {_PAPER_TRASH_FILTER_SQL}
ORDER BY c.updated_at DESC, c.id DESC
LIMIT :limit OFFSET :offset
""".strip()

# A generated note can exist under its folder id before search has indexed it.
_RESOLVED_TASK_SQL = """COALESCE(
    (SELECT p.task_id FROM note_search_documents p
     WHERE p.username = :username AND p.deleted = FALSE AND p.task_id = c.note_id),
    (SELECT t.id FROM task_jobs t
     WHERE t.clerk_user_id = :clerk_user_id AND t.id = c.note_id),
    (SELECT t.short_id FROM task_jobs t
     WHERE t.clerk_user_id = :clerk_user_id AND t.short_id = c.note_id LIMIT 1),
    (SELECT n.task_id FROM note_trash n
     WHERE n.clerk_user_id = :clerk_user_id AND n.task_id = c.note_id))"""

_RESOLVED_TASK_PARAM = f"({_RESOLVED_TASK_SQL})"

_SEARCH_COLUMNS = f"""{_LIST_COLUMNS},
{_RESOLVED_TASK_PARAM} IS NOT NULL AS note_task_exists,
{_RESOLVED_TASK_PARAM} AS note_task_id"""

_LIST_NOTE_CONVERSATIONS_SQL = f"""
SELECT {_LIST_COLUMNS}
FROM {_VISIBLE_CONVERSATIONS} c
WHERE c.clerk_user_id = :clerk_user_id
  AND c.deleted_at IS NULL
  AND {_PAPER_TRASH_FILTER_SQL}
  AND c.note_id = CAST(:note_id AS text)
ORDER BY c.updated_at DESC, c.id DESC
LIMIT :limit OFFSET :offset
""".strip()

_UPDATE_CONVERSATION_SQL = f"""
UPDATE chat_conversations
SET title = COALESCE(CAST(:title AS text), title),
    model = COALESCE(CAST(:model AS text), model),
    provider = CASE
        WHEN CAST(:model AS text) IS NULL THEN provider
        ELSE NULLIF(CAST(:provider AS text), '')
    END,
    thinking = CASE
        WHEN CAST(:model AS text) IS NULL THEN thinking
        ELSE NULLIF(CAST(:thinking AS text), '')
    END,
    resource_scope = CASE
        WHEN CAST(:set_resource_scope AS boolean) THEN CAST(:resource_scope AS jsonb)
        ELSE resource_scope
    END,
    custom_instruction = CASE
        WHEN CAST(:set_custom_instruction AS boolean) THEN CAST(:custom_instruction AS text)
        ELSE custom_instruction
    END
WHERE id = CAST(:id AS text)
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING {_CONVERSATION_COLUMNS}
""".strip()

_APPEND_TOUCH_SQL = f"""
UPDATE chat_conversations
SET title = COALESCE(CAST(:title AS text), title),
    model = COALESCE(CAST(:model AS text), model),
    provider = CASE
        WHEN CAST(:model AS text) IS NULL THEN provider
        ELSE NULLIF(CAST(:provider AS text), '')
    END,
    thinking = CASE
        WHEN CAST(:model AS text) IS NULL THEN thinking
        ELSE NULLIF(CAST(:thinking AS text), '')
    END,
    updated_at = GREATEST(updated_at, CAST(:updated_at AS timestamptz))
WHERE id = CAST(:id AS text)
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
RETURNING {_CONVERSATION_COLUMNS}
""".strip()

# A retry replaces only a terminal reply the user has not followed up on.
_SELECT_REPLACE_TARGET_SQL = """
SELECT role, parent_id, COALESCE(extra_metadata ->> 'status', '') AS status
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND id = CAST(:id AS text)
""".strip()

# Drops the message `:message_id` and every descendant, the branch a retry replaces.
_DELETE_MESSAGE_SUBTREE_SQL = """
WITH RECURSIVE subtree AS (
    SELECT id
    FROM chat_messages
    WHERE id = CAST(:message_id AS text)
      AND conversation_id = CAST(:conversation_id AS text)
      AND clerk_user_id = :clerk_user_id
    UNION
    SELECT child.id
    FROM chat_messages AS child
    JOIN subtree ON child.parent_id = subtree.id
    WHERE child.conversation_id = CAST(:conversation_id AS text)
      AND child.clerk_user_id = :clerk_user_id
)
DELETE FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND id IN (SELECT id FROM subtree)
""".strip()

_SELECT_CONVERSATION_MESSAGE_IDS_SQL = """
SELECT id
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
""".strip()

_SELECT_CONVERSATION_MESSAGE_TREE_SQL = """
SELECT id, parent_id, created_at
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
ORDER BY created_at ASC, id ASC
""".strip()

_TOUCH_CONVERSATION_SQL = """
UPDATE chat_conversations
SET updated_at = CURRENT_TIMESTAMP
WHERE id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND deleted_at IS NULL
""".strip()

# Purging a note removes every conversation about it, trashed ones included; messages cascade.
_DELETE_NOTE_CONVERSATIONS_SQL = """
DELETE FROM chat_conversations
WHERE clerk_user_id = :clerk_user_id
  AND note_id = CAST(:note_id AS text)
  AND legacy_note_state IS NULL
""".strip()

_SELECT_CONVERSATION_ATTACHMENT_METADATA_PAGE_SQL = """
SELECT extra_metadata
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND extra_metadata IS NOT NULL
ORDER BY created_at ASC, id ASC
LIMIT :limit OFFSET :offset
""".strip()

_SELECT_NOTE_CONVERSATION_ATTACHMENT_METADATA_PAGE_SQL = """
SELECT m.extra_metadata
FROM chat_messages m
JOIN chat_conversations c
  ON c.id = m.conversation_id
 AND c.clerk_user_id = m.clerk_user_id
WHERE m.clerk_user_id = :clerk_user_id
  AND c.note_id = CAST(:note_id AS text)
  AND c.legacy_note_state IS NULL
  AND m.extra_metadata IS NOT NULL
ORDER BY m.created_at ASC, m.id ASC
LIMIT :limit OFFSET :offset
""".strip()

_SELECT_REFERENCED_ATTACHMENT_IDS_SQL = """
SELECT DISTINCT candidate.clerk_user_id, candidate.attachment_id
FROM jsonb_to_recordset(CAST(:candidates AS jsonb))
     AS candidate(clerk_user_id text, attachment_id text)
JOIN chat_messages m
  ON m.clerk_user_id = candidate.clerk_user_id
WHERE m.extra_metadata IS NOT NULL
  AND (
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.extra_metadata -> 'attachments') = 'array'
             THEN m.extra_metadata -> 'attachments'
             ELSE '[]'::jsonb END
      ) AS attachment
      WHERE attachment ->> 'id' = candidate.attachment_id
    )
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.extra_metadata -> 'sources') = 'array'
             THEN m.extra_metadata -> 'sources'
             ELSE '[]'::jsonb END
      ) AS source
      WHERE source ->> 'kind' = 'attachment'
        AND source ->> 'id' = candidate.attachment_id
    )
  )
""".strip()

_LIVE_ATTACHMENT_FILTER_SQL = f"""
  AND EXISTS (
    SELECT 1 FROM {_VISIBLE_CONVERSATIONS} c
    WHERE c.id = m.conversation_id
      AND c.clerk_user_id = m.clerk_user_id
      AND c.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM note_trash n
        WHERE n.clerk_user_id = c.clerk_user_id AND n.task_id = c.note_id
      )
      AND {_PAPER_TRASH_FILTER_SQL}
  )
"""

_SELECT_STORAGE_OWNERS_SQL = """
SELECT clerk_subject, storage_owner_key
FROM users
""".strip()

_INSERT_MESSAGE_SQL = f"""
INSERT INTO chat_messages (
    id,
    conversation_id,
    clerk_user_id,
    role,
    content,
    parent_id,
    model,
    provider,
    quoted_text,
    extra_metadata
)
VALUES (
    CAST(:id AS text),
    CAST(:conversation_id AS text),
    :clerk_user_id,
    :role,
    :content,
    CAST(:parent_id AS text),
    :model,
    :provider,
    :quoted_text,
    CAST(:extra_metadata AS jsonb)
)
RETURNING {_MESSAGE_COLUMNS}
""".strip()

_INSERT_TIMED_MESSAGE_SQL = """
INSERT INTO chat_messages (
    id,
    conversation_id,
    clerk_user_id,
    role,
    content,
    parent_id,
    model,
    provider,
    quoted_text,
    extra_metadata,
    created_at
)
VALUES (
    CAST(:id AS text),
    CAST(:conversation_id AS text),
    :clerk_user_id,
    :role,
    :content,
    CAST(:parent_id AS text),
    :model,
    :provider,
    :quoted_text,
    CAST(:extra_metadata AS jsonb),
    CAST(:created_at AS timestamptz)
)
""".strip()

_SELECT_ONE_MESSAGE_SQL = f"""
SELECT {_MESSAGE_COLUMNS}
FROM chat_messages
WHERE id = CAST(:message_id AS text)
  AND conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND EXISTS (
      SELECT 1 FROM chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.deleted_at IS NULL
  )
""".strip()

_UPDATE_MESSAGE_FEEDBACK_SQL = f"""
UPDATE chat_messages
SET feedback_rating = CAST(:rating AS text),
    feedback_reason = CAST(:reason AS text)
WHERE id = CAST(:message_id AS text)
  AND conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND EXISTS (
      SELECT 1 FROM chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.deleted_at IS NULL
  )
RETURNING {_MESSAGE_COLUMNS}
""".strip()

_MESSAGE_SCOPE = """
    WHERE conversation_id = CAST(:conversation_id AS text)
      AND clerk_user_id = :clerk_user_id
      AND EXISTS (
          SELECT 1 FROM chat_conversations c
          WHERE c.id = chat_messages.conversation_id
            AND c.deleted_at IS NULL
      )
""".strip()

# Every message of a conversation, oldest first, in bounded pages.
_SELECT_MESSAGES_PAGE_SQL = f"""
SELECT {_MESSAGE_COLUMNS}
FROM chat_messages
{_MESSAGE_SCOPE}
ORDER BY created_at ASC, id ASC
LIMIT :limit OFFSET :offset
""".strip()

# The newest messages first, in bounded pages; callers reverse the collected rows.
_SELECT_LATEST_MESSAGES_PAGE_SQL = f"""
SELECT {_MESSAGE_COLUMNS}
FROM chat_messages
{_MESSAGE_SCOPE}
ORDER BY created_at DESC, id DESC
LIMIT :limit OFFSET :offset
""".strip()

# The root-to-leaf ancestor chain of `:leaf_id` (or the newest leaf when NULL), returned in bounded
# pages from the root down. A null parent is a root branch; historical linear rows were linked once by
# migration 0028. The visited array stops a cycle from looping.
_BRANCH_PATH_SQL = f"""
WITH RECURSIVE ordered AS (
    SELECT id, created_at, parent_id
    FROM chat_messages
    {_MESSAGE_SCOPE}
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
LIMIT :limit OFFSET :offset
""".strip()

_SELECT_MESSAGE_OWNERS_SQL = "SELECT id, conversation_id FROM chat_messages WHERE id IN ({placeholders})"

# A conversation in the trash has no messages for any reader, so the count and the first-user
# lookup see none either; both backends agree with `_SELECT_MESSAGES_SQL`.
_COUNT_MESSAGES_SQL = """
SELECT COUNT(*) AS count
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND EXISTS (
      SELECT 1 FROM chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.deleted_at IS NULL
  )
""".strip()

_FIRST_USER_MESSAGE_SQL = f"""
SELECT {_MESSAGE_COLUMNS}
FROM chat_messages
WHERE conversation_id = CAST(:conversation_id AS text)
  AND clerk_user_id = :clerk_user_id
  AND role = 'user'
  AND EXISTS (
      SELECT 1 FROM chat_conversations c
      WHERE c.id = chat_messages.conversation_id
        AND c.deleted_at IS NULL
  )
ORDER BY created_at ASC
LIMIT 1
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ChatStoreError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _parse_datetime(value: object) -> datetime:
    if isinstance(value, datetime):
        return value.replace(tzinfo=None) if value.tzinfo is not None else value
    if isinstance(value, str):
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            return datetime.now(UTC).replace(tzinfo=None)
        if parsed.tzinfo is not None:
            return parsed.astimezone(UTC).replace(tzinfo=None)
        return parsed
    return datetime.now(UTC).replace(tzinfo=None)


def attachment_ids_in_metadata(value: object) -> set[str]:
    """Attachment ids referenced by one stored message's metadata (sent attachments and used sources)."""
    metadata = _parse_metadata(value)
    if not metadata:
        return set()
    ids: set[str] = set()
    attachments = metadata.get("attachments")
    if isinstance(attachments, list):
        for item in attachments:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]:
                ids.add(item["id"])
    sources = metadata.get("sources")
    if isinstance(sources, list):
        for item in sources:
            if (
                isinstance(item, dict)
                and item.get("kind") == "attachment"
                and isinstance(item.get("id"), str)
                and item["id"]
            ):
                ids.add(item["id"])
    return ids


def _parse_metadata(value: object) -> dict | None:
    if value is None:
        return None
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None
    return None


def _conversation(row: dict) -> ConversationRecord:
    try:
        return ConversationRecord(
            id=str(row["id"]),
            clerk_user_id=str(row["clerk_user_id"]),
            title=str(row["title"]),
            note_id=str(row["note_id"]) if row.get("note_id") is not None else None,
            model=str(row["model"]) if row.get("model") is not None else None,
            provider=str(row["provider"]) if row.get("provider") is not None else None,
            thinking=str(row["thinking"]) if row.get("thinking") is not None else None,
            created_at=_parse_datetime(row.get("created_at")),
            updated_at=_parse_datetime(row.get("updated_at")),
            resource_scope=_parse_metadata(row.get("resource_scope")),
            custom_instruction=(str(row["custom_instruction"]) if row.get("custom_instruction") is not None else None),
        )
    except (KeyError, TypeError, ValueError):
        raise ChatStoreError("RDS Data API returned an invalid conversation") from None


def _message(row: dict) -> MessageRecord:
    try:
        return MessageRecord(
            id=str(row["id"]),
            conversation_id=str(row["conversation_id"]),
            clerk_user_id=str(row["clerk_user_id"]),
            role=str(row["role"]),
            content=str(row["content"]),
            model=str(row["model"]) if row.get("model") is not None else None,
            provider=str(row["provider"]) if row.get("provider") is not None else None,
            quoted_text=str(row["quoted_text"]) if row.get("quoted_text") is not None else None,
            extra_metadata=_parse_metadata(row.get("extra_metadata")),
            created_at=_parse_datetime(row.get("created_at")),
            parent_id=str(row["parent_id"]) if row.get("parent_id") is not None else None,
            feedback_rating=str(row["feedback_rating"]) if row.get("feedback_rating") is not None else None,
            feedback_reason=str(row["feedback_reason"]) if row.get("feedback_reason") is not None else None,
        )
    except (KeyError, TypeError, ValueError):
        raise ChatStoreError("RDS Data API returned an invalid chat message") from None


def _timestamp(value: datetime) -> str:
    return value.replace(tzinfo=UTC).isoformat()


def _insert_messages(
    transaction,
    conversation_id: str,
    clerk_user_id: str,
    messages: Sequence[NewMessage],
):
    """Insert `messages` that are new to this conversation; replays of stored ids are skipped."""
    if not messages:
        return None
    placeholders = ", ".join(f"CAST(:id_{position} AS text)" for position in range(len(messages)))
    owners = transaction.query(
        _SELECT_MESSAGE_OWNERS_SQL.format(placeholders=placeholders),
        {f"id_{position}": message.id for position, message in enumerate(messages)},
    )
    stored = {str(row["id"]) for row in owners if str(row["conversation_id"]) == conversation_id}
    if len(stored) != len(owners):
        raise MessageIdConflictError("A message id belongs to another conversation")
    existing_rows = transaction.query(
        _SELECT_CONVERSATION_MESSAGE_TREE_SQL,
        {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id},
    )
    existing = [
        TreeMessage(
            id=str(row["id"]),
            parent_id=str(row["parent_id"]) if row.get("parent_id") is not None else None,
            created_at=_parse_datetime(row.get("created_at")),
        )
        for row in existing_rows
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
        transaction.execute(
            _INSERT_TIMED_MESSAGE_SQL,
            {
                "id": message.id,
                "conversation_id": conversation_id,
                "clerk_user_id": clerk_user_id,
                "role": message.role,
                "content": message.content,
                "parent_id": planned.parent_id,
                "model": message.model,
                "provider": message.provider,
                "quoted_text": message.quoted_text,
                "extra_metadata": json.dumps(message.extra_metadata or {}, separators=(",", ":"), allow_nan=False),
                "created_at": _timestamp(planned.created_at),
            },
        )
    return plan


def create_conversation(
    clerk_user_id: str,
    title: str = "New Chat",
    note_id: str | None = None,
    *,
    model: str | None = None,
    provider: str | None = None,
    thinking: str | None = None,
    created_at: datetime | None = None,
    updated_at: datetime | None = None,
    messages: Sequence[NewMessage] = (),
    keep: int | None = None,
    resource_scope: dict | None = None,
    custom_instruction: str | None = None,
    import_id: str | None = None,
) -> ConversationRecord:
    """Create a conversation with its first `messages`, then evict all but the `keep` latest ones."""
    now = datetime.now(UTC).replace(tzinfo=None)
    conversation_id = import_id or str(uuid4())
    parameters = {
        "id": conversation_id,
        "clerk_user_id": clerk_user_id,
        "title": title[:256],
        "note_id": note_id,
        "model": model,
        "provider": provider,
        "thinking": thinking,
        "resource_scope": json.dumps(resource_scope, separators=(",", ":")) if resource_scope is not None else None,
        "custom_instruction": custom_instruction,
        "created_at": _timestamp(created_at or now),
        "updated_at": _timestamp(updated_at or now),
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_INSERT_CONVERSATION_SQL, parameters)
            if len(rows) == 1:
                _insert_messages(transaction, conversation_id, clerk_user_id, messages)
                if keep is not None:
                    evicted = transaction.query(
                        _EVICT_CONVERSATIONS_SQL, {"clerk_user_id": clerk_user_id, "keep": int(keep)}
                    )
                    if import_id and any(str(row["id"]) == import_id for row in evicted):
                        raise ImportOutsideHistoryError()
    except (ImportOutsideHistoryError, MessageIdConflictError, MessageParentError):
        raise
    except Exception as exc:
        raise ChatStoreError("Conversation creation failed") from exc
    if not rows and import_id is not None:
        raise ConversationIdConflictError()
    if len(rows) != 1:
        raise ChatStoreError("Conversation creation returned no row")
    return _conversation(rows[0])


def get_conversation(conversation_id: str, clerk_user_id: str) -> ConversationRecord | None:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _SELECT_CONVERSATION_SQL,
                {"id": conversation_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise ChatStoreError("Conversation lookup failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise ChatStoreError("Conversation lookup returned more than one row")
    return _conversation(rows[0])


def list_conversations(
    clerk_user_id: str,
    limit: int = 50,
    *,
    note_id: str | None = None,
    offset: int = 0,
) -> list[ConversationSummary]:
    parameters: dict[str, object] = {"clerk_user_id": clerk_user_id, "limit": int(limit), "offset": int(offset)}
    if note_id is not None:
        parameters["note_id"] = note_id
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _LIST_CONVERSATIONS_SQL if note_id is None else _LIST_NOTE_CONVERSATIONS_SQL,
                parameters,
            )
    except Exception as exc:
        raise ChatStoreError("Conversation listing failed") from exc
    try:
        return [ConversationSummary(_conversation(row), int(row["message_count"])) for row in rows]
    except (KeyError, TypeError, ValueError):
        raise ChatStoreError("RDS Data API returned an invalid conversation count") from None


def _search_conditions(filters: ConversationSearch) -> tuple[list[str], dict[str, object]]:
    """The WHERE fragments and parameters of one conversation search."""
    _container_table = {"course_id": "courses", "folder_id": "note_folders"}
    resolved = _RESOLVED_TASK_PARAM
    conditions = [
        "c.clerk_user_id = :clerk_user_id",
        "c.deleted_at IS NULL",
        # A conversation whose note is in the trash has no place to open, so it stays out of
        # results, including conversations opened under a verified file alias.
        f"""NOT EXISTS (SELECT 1 FROM note_trash n
            WHERE n.clerk_user_id = :clerk_user_id AND n.task_id = {resolved})""",
        _PAPER_TRASH_FILTER_SQL,
    ]
    parameters: dict[str, object] = {"username": filters.username}
    if filters.pattern:
        # LOWER on both sides folds the term and the title with one database implementation.
        conditions.append("LOWER(c.title) LIKE LOWER(:pattern) ESCAPE '!'")
        parameters["pattern"] = filters.pattern
    if filters.anchor_task_id is not None:
        # The note anchor filters by the same resolved task the attribution uses, so every
        # stored id form of that note matches - a pure id, the current composite, and the
        # composites of names the note had before a rename or before the index saw it.
        conditions.append(f"{resolved} = CAST(:anchor_task_id AS text)")
        parameters["anchor_task_id"] = filters.anchor_task_id
    if filters.note_paper_forms:
        conditions.append(
            "c.note_id IN (SELECT value FROM jsonb_array_elements_text(CAST(:note_paper_forms AS jsonb)))"
        )
        parameters["note_paper_forms"] = json.dumps(sorted(filters.note_paper_forms))
    for column, value, papers in (
        ("course_id", filters.course_id, filters.paper_courses),
        ("folder_id", filters.folder_id, filters.paper_folders),
    ):
        if value is None:
            continue
        # The conversation's container is the container of its note's resolved task row, and
        # the container only counts while it is live. A paper chat follows the paper's own
        # course or folder instead of a task row.
        live = f"""EXISTS (SELECT 1 FROM {_container_table[column]} e WHERE e.id = t.{column}
                    AND e.clerk_user_id = c.clerk_user_id AND e.deleted_at IS NULL)"""
        if value == "":
            paper_forms = ""
            if papers.contained:
                contained_param = f"{column}_contained_papers"
                parameters[contained_param] = json.dumps(sorted(papers.contained))
                # IS NULL keeps standalone chats: NULL NOT IN (...) would drop them.
                paper_forms = (
                    " AND (c.note_id IS NULL OR c.note_id NOT IN"
                    f" (SELECT value FROM jsonb_array_elements_text(CAST(:{contained_param} AS jsonb))))"
                )
            conditions.append(
                f"""(({resolved} IS NULL OR NOT EXISTS (SELECT 1 FROM task_jobs t
                    WHERE t.clerk_user_id = :clerk_user_id AND t.id = {resolved}
                    AND t.{column} IS NOT NULL AND {live}))){paper_forms}"""
            )
            continue
        condition = f"""EXISTS (SELECT 1 FROM task_jobs t WHERE t.clerk_user_id = :clerk_user_id
                AND t.id = {resolved} AND CAST(t.{column} AS text) = CAST(:{column} AS text) AND {live})"""
        if papers.matching:
            matching_param = f"{column}_matching_papers"
            parameters[matching_param] = json.dumps(sorted(papers.matching))
            condition = (
                f"({condition} OR c.note_id IN"
                f" (SELECT value FROM jsonb_array_elements_text(CAST(:{matching_param} AS jsonb))))"
            )
        conditions.append(condition)
        parameters[column] = value
    if filters.updated_after is not None:
        conditions.append("c.updated_at >= :updated_after")
        parameters["updated_after"] = _timestamp(filters.updated_after)
    if filters.updated_before is not None:
        conditions.append("c.updated_at < :updated_before")
        parameters["updated_before"] = _timestamp(filters.updated_before)
    return conditions, parameters


def search_conversations(clerk_user_id: str, filters: ConversationSearch) -> list[ConversationSummary]:
    """Find the caller's conversations by title, newest activity first."""
    conditions, parameters = _search_conditions(filters)
    parameters["clerk_user_id"] = clerk_user_id
    parameters["limit"] = int(filters.limit) + 1
    parameters["offset"] = int(filters.offset)
    sql = f"SELECT {_SEARCH_COLUMNS} FROM {_VISIBLE_CONVERSATIONS} c WHERE {' AND '.join(conditions)} ORDER BY c.updated_at DESC, c.id DESC LIMIT :limit OFFSET :offset"
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(sql, parameters)
    except Exception as exc:
        raise ChatStoreError("Conversation search failed") from exc
    try:
        return [
            ConversationSummary(
                _conversation(row),
                int(row["message_count"]),
                note_task_exists=bool(row["note_task_exists"]),
                note_task_id=str(row["note_task_id"]) if row.get("note_task_id") is not None else None,
            )
            for row in rows
        ]
    except (KeyError, TypeError, ValueError):
        raise ChatStoreError("RDS Data API returned an invalid conversation count") from None


def update_conversation(
    conversation_id: str,
    clerk_user_id: str,
    *,
    title: str | None = None,
    model: str | None = None,
    provider: str | None = None,
    thinking: str | None = None,
    resource_scope=UNSET,
    custom_instruction=UNSET,
) -> ConversationRecord | None:
    """Change provided fields; `UNSET` leaves a field as it is and explicit None clears scope/instruction.

    Giving `model` writes `provider` and `thinking` in the same update, clearing each with an empty value.
    """
    set_resource_scope = resource_scope is not UNSET
    set_custom_instruction = custom_instruction is not UNSET
    scope_value = (
        json.dumps(resource_scope, separators=(",", ":")) if set_resource_scope and resource_scope is not None else None
    )
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _UPDATE_CONVERSATION_SQL,
                {
                    "id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                    "title": title[:256] if title is not None else None,
                    "model": model,
                    "provider": provider,
                    "thinking": thinking,
                    "set_resource_scope": set_resource_scope,
                    "resource_scope": scope_value,
                    "set_custom_instruction": set_custom_instruction,
                    "custom_instruction": custom_instruction if set_custom_instruction else None,
                },
            )
    except Exception as exc:
        raise ChatStoreError("Conversation update failed") from exc
    if not rows:
        return None
    if len(rows) != 1:
        raise ChatStoreError("Conversation update returned more than one row")
    return _conversation(rows[0])


def update_title(conversation_id: str, clerk_user_id: str, title: str) -> ConversationRecord | None:
    return update_conversation(conversation_id, clerk_user_id, title=title)


def append_messages(
    conversation_id: str,
    clerk_user_id: str,
    messages: Sequence[NewMessage],
    *,
    updated_at: datetime,
    title: str | None = None,
    model: str | None = None,
    provider: str | None = None,
    thinking: str | None = None,
    replace_from: str | None = None,
) -> ConversationSummary | None:
    """Append messages to an owned conversation; `replace_from` first drops that message and its descendants."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _APPEND_TOUCH_SQL,
                {
                    "id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                    "title": title[:256] if title is not None else None,
                    "model": model,
                    "provider": provider,
                    "thinking": thinking,
                    "updated_at": _timestamp(updated_at),
                },
            )
            if not rows:
                return None
            if replace_from is not None:
                transaction.execute(
                    _DELETE_MESSAGE_SUBTREE_SQL,
                    {
                        "conversation_id": conversation_id,
                        "clerk_user_id": clerk_user_id,
                        "message_id": replace_from,
                    },
                )
            _insert_messages(transaction, conversation_id, clerk_user_id, messages)
            counts = transaction.query(
                _COUNT_MESSAGES_SQL,
                {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id},
            )
    except (MessageIdConflictError, MessageParentError):
        raise
    except Exception as exc:
        raise ChatStoreError("Chat message append failed") from exc
    try:
        return ConversationSummary(_conversation(rows[0]), int(counts[0]["count"]))
    except (IndexError, KeyError, TypeError, ValueError):
        raise ChatStoreError("Chat message append returned an invalid count") from None


def _metadata_attachment_ids(rows: list[dict]) -> set[str]:
    ids: set[str] = set()
    for row in rows:
        ids.update(attachment_ids_in_metadata(row.get("extra_metadata")))
    return ids


def attachment_candidate_pairs(
    clerk_user_id: str | Sequence[tuple[str, str]] | None = None,
    attachment_ids: Sequence[str] | None = None,
) -> list[tuple[str, str]]:
    """Normalize one user's ids or explicit user/id pairs into unique candidate pairs."""
    if isinstance(clerk_user_id, str):
        if attachment_ids is None:
            raise ValueError("attachment_ids is required when a clerk_user_id is given")
        pairs = [(clerk_user_id, str(attachment_id)) for attachment_id in attachment_ids]
    elif attachment_ids is None:
        pairs = [(str(owner), str(attachment_id)) for owner, attachment_id in (clerk_user_id or [])]
    else:
        raise ValueError("Pass a clerk_user_id with attachment_ids or explicit candidate pairs")
    return list(dict.fromkeys((owner, attachment_id) for owner, attachment_id in pairs if owner and attachment_id))


def referenced_attachment_pairs(
    candidates: Sequence[tuple[str, str]],
    *,
    exclude_trashed: bool = False,
) -> set[tuple[str, str]]:
    """The candidate user/attachment pairs referenced by stored chat messages."""
    pairs = attachment_candidate_pairs(candidates)
    if not pairs:
        return set()
    payload = json.dumps(
        [{"clerk_user_id": clerk_user_id, "attachment_id": attachment_id} for clerk_user_id, attachment_id in pairs],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    sql = _SELECT_REFERENCED_ATTACHMENT_IDS_SQL
    if exclude_trashed:
        sql += _LIVE_ATTACHMENT_FILTER_SQL
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(sql, {"candidates": payload})
    except Exception as exc:
        raise ChatStoreError("Attachment reference lookup failed") from exc
    allowed = set(pairs)
    return {
        (str(row["clerk_user_id"]), str(row["attachment_id"]))
        for row in rows
        if (str(row.get("clerk_user_id")), str(row.get("attachment_id"))) in allowed
    }


def referenced_attachment_ids(
    clerk_user_id: str | Sequence[tuple[str, str]] | None = None,
    attachment_ids: Sequence[str] | None = None,
    *,
    exclude_trashed: bool = False,
) -> set[str]:
    """Attachment ids among the candidates referenced by stored chat messages of their owners."""
    return {
        attachment_id
        for _clerk_user_id, attachment_id in referenced_attachment_pairs(
            attachment_candidate_pairs(clerk_user_id, attachment_ids),
            exclude_trashed=exclude_trashed,
        )
    }


def list_storage_owners() -> list[tuple[str, str]]:
    """Every account's (clerk subject, storage owner key) pair."""
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_STORAGE_OWNERS_SQL, {})
    except Exception as exc:
        raise ChatStoreError("Storage owner listing failed") from exc
    return [
        (str(row["clerk_subject"]), str(row["storage_owner_key"]))
        for row in rows
        if row.get("clerk_subject") and row.get("storage_owner_key")
    ]


def conversation_attachment_ids(conversation_id: str, clerk_user_id: str) -> set[str]:
    """Attachment ids referenced by any message of one conversation, including trashed conversations."""
    try:
        with _database().transaction() as transaction:
            rows = _query_pages(
                transaction,
                _SELECT_CONVERSATION_ATTACHMENT_METADATA_PAGE_SQL,
                {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise ChatStoreError("Conversation attachment lookup failed") from exc
    return _metadata_attachment_ids(rows)


def note_conversation_attachment_ids(clerk_user_id: str, note_id: str) -> set[str]:
    """Attachment ids referenced by every conversation about a note, trashed ones included."""
    try:
        with _database().transaction() as transaction:
            rows = _query_pages(
                transaction,
                _SELECT_NOTE_CONVERSATION_ATTACHMENT_METADATA_PAGE_SQL,
                {"clerk_user_id": clerk_user_id, "note_id": note_id},
            )
    except Exception as exc:
        raise ChatStoreError("Note conversation attachment lookup failed") from exc
    return _metadata_attachment_ids(rows)


def delete_note_conversations(clerk_user_id: str, note_id: str) -> int:
    """Delete every conversation (trashed or live) about a note that was purged; messages cascade."""
    try:
        with _database().transaction() as transaction:
            return int(
                transaction.execute(
                    _DELETE_NOTE_CONVERSATIONS_SQL,
                    {"clerk_user_id": clerk_user_id, "note_id": note_id},
                )
            )
    except Exception as exc:
        raise ChatStoreError("Conversation deletion for a note failed") from exc


def add_message(
    *,
    conversation_id: str,
    clerk_user_id: str,
    role: str,
    content: str,
    model: str | None = None,
    provider: str | None = None,
    quoted_text: str | None = None,
    extra_metadata: dict | None = None,
) -> MessageRecord:
    message_id = str(uuid4())
    now = datetime.now(UTC).replace(tzinfo=None)
    new_message = NewMessage(
        id=message_id,
        role=role,
        content=content,
        created_at=now,
        model=model,
        provider=provider,
        quoted_text=quoted_text,
        extra_metadata=extra_metadata,
        parent_specified=False,
    )
    try:
        with _database().transaction() as transaction:
            updated = transaction.execute(
                _TOUCH_CONVERSATION_SQL,
                {
                    "conversation_id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                },
            )
            if updated != 1:
                raise ChatStoreError("Conversation for chat message was not found")
            _insert_messages(transaction, conversation_id, clerk_user_id, [new_message])
            rows = transaction.query(
                _SELECT_ONE_MESSAGE_SQL,
                {
                    "conversation_id": conversation_id,
                    "message_id": message_id,
                    "clerk_user_id": clerk_user_id,
                },
            )
    except MessageIdConflictError:
        raise
    except MessageParentError:
        raise
    except Exception as exc:
        raise ChatStoreError("Chat message creation failed") from exc
    if len(rows) != 1:
        raise ChatStoreError("Chat message creation returned no row")
    return _message(rows[0])


_PAGE_ROWS = 200


def _query_pages(transaction, sql: str, parameters: dict[str, object], *, newest_first_limit: int | None = None):
    """Read complete result pages; an oversized Data API response retries with a smaller page."""
    page_size = _PAGE_ROWS
    offset = 0
    rows: list[dict] = []
    while newest_first_limit is None or len(rows) < newest_first_limit:
        remaining = _PAGE_ROWS if newest_first_limit is None else newest_first_limit - len(rows)
        want = min(page_size, remaining)
        try:
            page = transaction.query(sql, {**parameters, "limit": want, "offset": offset})
        except DataApiResponseTooLargeError:
            if want <= 1:
                raise
            page_size = max(1, want // 2)
            continue
        rows.extend(page)
        offset += len(page)
        if len(page) < want:
            break
    return rows


def get_messages(conversation_id: str, clerk_user_id: str, limit: int | None = None) -> list[MessageRecord]:
    parameters: dict[str, object] = {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id}
    try:
        with _database().transaction() as transaction:
            if limit is None:
                rows = _query_pages(transaction, _SELECT_MESSAGES_PAGE_SQL, parameters)
            else:
                latest = _query_pages(
                    transaction,
                    _SELECT_LATEST_MESSAGES_PAGE_SQL,
                    parameters,
                    newest_first_limit=int(limit),
                )
                rows = list(reversed(latest))
    except Exception as exc:
        raise ChatStoreError("Chat message listing failed") from exc
    return [_message(row) for row in rows]


def get_branch_messages(
    conversation_id: str,
    clerk_user_id: str,
    leaf_id: str | None = None,
) -> list[MessageRecord]:
    """The messages from the root to `leaf_id` (or the newest leaf when None), oldest first."""
    try:
        with _database().transaction() as transaction:
            rows = _query_pages(
                transaction,
                _BRANCH_PATH_SQL,
                {
                    "conversation_id": conversation_id,
                    "clerk_user_id": clerk_user_id,
                    "leaf_id": leaf_id,
                },
            )
    except Exception as exc:
        raise ChatStoreError("Chat branch listing failed") from exc
    return [_message(row) for row in rows]


def get_message_count(conversation_id: str, clerk_user_id: str) -> int:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _COUNT_MESSAGES_SQL,
                {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise ChatStoreError("Chat message count failed") from exc
    if not rows:
        return 0
    try:
        return int(rows[0]["count"])
    except (KeyError, TypeError, ValueError):
        raise ChatStoreError("Chat message count returned invalid value") from None


def is_first_user_message(conversation_id: str, clerk_user_id: str) -> bool:
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(
                _FIRST_USER_MESSAGE_SQL,
                {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id},
            )
    except Exception as exc:
        raise ChatStoreError("Chat first-user-message lookup failed") from exc
    return not rows


def set_message_feedback(
    conversation_id: str,
    message_id: str,
    clerk_user_id: str,
    *,
    rating: str | None,
    reason: str | None,
) -> MessageRecord | None:
    """Set or clear the feedback of an owned assistant message; returns None when it is not found."""
    parameters = {
        "conversation_id": conversation_id,
        "message_id": message_id,
        "clerk_user_id": clerk_user_id,
        "rating": rating,
        "reason": reason if rating is not None else None,
    }
    try:
        with _database().transaction() as transaction:
            rows = transaction.query(_SELECT_ONE_MESSAGE_SQL, parameters)
            if not rows:
                return None
            message = _message(rows[0])
            if message.role != "assistant":
                raise MessageFeedbackTargetError("Feedback is only stored on assistant messages")
            updated = transaction.query(_UPDATE_MESSAGE_FEEDBACK_SQL, parameters)
    except MessageFeedbackTargetError:
        raise
    except Exception as exc:
        raise ChatStoreError("Chat message feedback update failed") from exc
    if len(updated) != 1:
        raise ChatStoreError("Chat message feedback update returned no row")
    return _message(updated[0])


def turn_conversation(tx, conversation_id: str, clerk_user_id: str) -> ConversationSummary | None:
    rows = tx.query(_SELECT_CONVERSATION_SQL, {"id": conversation_id, "clerk_user_id": clerk_user_id})
    if not rows:
        return None
    counts = tx.query(_COUNT_MESSAGES_SQL, {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id})
    return ConversationSummary(_conversation(rows[0]), int(counts[0]["count"]))


def create_turn_conversation(
    tx,
    conversation_id: str,
    clerk_user_id: str,
    *,
    title: str,
    note_id: str | None,
    model: str,
    provider: str | None = None,
    thinking: str | None = None,
    resource_scope: dict | None,
    custom_instruction: str | None,
    keep: int,
) -> ConversationSummary:
    now = _timestamp(datetime.now(UTC))
    rows = tx.query(
        _INSERT_CONVERSATION_SQL,
        {
            "id": conversation_id,
            "clerk_user_id": clerk_user_id,
            "title": title,
            "note_id": note_id,
            "model": model,
            "provider": provider,
            "thinking": thinking,
            "resource_scope": json.dumps(resource_scope) if resource_scope is not None else None,
            "custom_instruction": custom_instruction,
            "created_at": now,
            "updated_at": now,
        },
    )
    if not rows:
        raise ConversationIdConflictError()
    tx.query(_EVICT_CONVERSATIONS_SQL, {"clerk_user_id": clerk_user_id, "keep": keep})
    return ConversationSummary(_conversation(rows[0]), 0)


def write_turn_question(
    tx,
    conversation_id: str,
    clerk_user_id: str,
    *,
    turn_id: str,
    model: str,
    provider: str | None = None,
    thinking: str | None = None,
    question: NewMessage | None,
    parent_id: str,
    replace_from: str | None,
) -> None:
    keys = {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id}
    touched = tx.query(
        _APPEND_TOUCH_SQL,
        {
            "id": conversation_id,
            "clerk_user_id": clerk_user_id,
            "title": None,
            "model": model,
            "provider": provider,
            "thinking": thinking,
            "updated_at": _timestamp(datetime.now(UTC)),
        },
    )
    if not touched:
        raise ConversationIdConflictError()
    if tx.query("SELECT id FROM chat_messages WHERE id = CAST(:id AS text)", {"id": turn_id}):
        raise MessageIdConflictError()
    if question:
        if tx.query("SELECT id FROM agent_turns WHERE id = CAST(:id AS text)", {"id": question.id}):
            raise MessageIdConflictError()
        if question.parent_id is not None and not tx.query(
            _SELECT_CONVERSATION_MESSAGE_IDS_SQL + " AND role = 'assistant' AND id = CAST(:id AS text)",
            {**keys, "id": question.parent_id},
        ):
            raise MessageParentError()
        plan = _insert_messages(tx, conversation_id, clerk_user_id, [question])
        if not plan.messages:
            raise MessageIdConflictError()
    elif not tx.query(
        _SELECT_CONVERSATION_MESSAGE_IDS_SQL + " AND role = 'user' AND id = CAST(:id AS text)",
        {**keys, "id": parent_id},
    ):
        raise MessageParentError()
    if replace_from:
        target = tx.query(_SELECT_REPLACE_TARGET_SQL, {**keys, "id": replace_from})
        if not target:
            raise ReplyReplacedError()
        row = target[0]
        if row["role"] != "assistant" or row["parent_id"] != parent_id:
            raise MessageParentError()
        if tx.query(
            _SELECT_CONVERSATION_MESSAGE_IDS_SQL + " AND parent_id = CAST(:id AS text) LIMIT 1",
            {**keys, "id": replace_from},
        ):
            raise ReplyReplacedError()
        if row["status"] not in ("failed", "stopped"):
            raise ReplyReplacedError()
        tx.execute(_DELETE_MESSAGE_SUBTREE_SQL, {**keys, "message_id": replace_from})


def save_turn_reply(
    tx,
    *,
    conversation_id: str,
    clerk_user_id: str,
    message_id: str,
    parent_id: str,
    model: str,
    provider: str | None,
    content: str,
    metadata: dict,
    title: str | None,
) -> None:
    keys = {"conversation_id": conversation_id, "clerk_user_id": clerk_user_id}
    # An owner recovering a lost turn updates the same reply and keeps its feedback.
    written = tx.query(
        _INSERT_TIMED_MESSAGE_SQL
        + """
        ON CONFLICT (id) DO UPDATE SET
            content = EXCLUDED.content, extra_metadata = EXCLUDED.extra_metadata,
            model = EXCLUDED.model, provider = EXCLUDED.provider
        WHERE chat_messages.conversation_id = EXCLUDED.conversation_id
          AND chat_messages.clerk_user_id = EXCLUDED.clerk_user_id
          AND chat_messages.parent_id = EXCLUDED.parent_id AND chat_messages.role = 'assistant'
        RETURNING id""",
        {
            **keys,
            "id": message_id,
            "role": "assistant",
            "content": content,
            "parent_id": parent_id,
            "model": model,
            "provider": provider,
            "quoted_text": None,
            "extra_metadata": json.dumps(metadata, allow_nan=False),
            "created_at": _timestamp(datetime.now(UTC)),
        },
    )
    if not written:
        raise MessageIdConflictError()
    tx.execute(
        """UPDATE chat_conversations SET title = COALESCE(CAST(:title AS text), title),
               updated_at = GREATEST(updated_at, CURRENT_TIMESTAMP)
           WHERE id = CAST(:conversation_id AS text) AND clerk_user_id = :clerk_user_id""",
        {**keys, "title": title},
    )


def record_turn_attachments(
    tx, conversation_id: str, clerk_user_id: str, message_id: str, attachments: list[dict]
) -> None:
    tx.execute(
        """UPDATE chat_messages
           SET extra_metadata = jsonb_set(CAST(extra_metadata AS jsonb), '{attachments}', CAST(:attachments AS jsonb))
           WHERE conversation_id = CAST(:cid AS text) AND clerk_user_id = :uid AND id = CAST(:id AS text)""",
        {"cid": conversation_id, "uid": clerk_user_id, "id": message_id, "attachments": json.dumps(attachments)},
    )
