"""
Consolidated database models for the application.

Contains all SQLModel ORM models:
- AuthUser: Authentication and user management (clerk_user_id primary key)
- TaskJob: Long-running task tracking
- ChatConversation: Chat conversation metadata
- ChatMessage: Individual chat messages
- TokenTransaction: Token balance ledger
- UsageEvent: One metered gateway call

Uses SQLModel for ORM with SQLAlchemy backend.
Supports both PostgreSQL (JSONB) and SQLite (JSON as TEXT).

Legacy tables dropped (hard cutover to Clerk): TaskLog, UserConfig, SubscriptionPlan.
"""

from __future__ import annotations

import secrets
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    desc,
    false,
    text,
    true,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.types import JSON
from sqlmodel import Field, SQLModel

# JSON column type with PostgreSQL JSONB optimization
JSON_TYPE = JSON().with_variant(JSONB, "postgresql")

# A conversation belongs to one note by its exact chat key: the workbench uses the stable task id
# and the paper reader uses its document key. `NoteSearchDocument` bounds task id and file name,
# so this limit also covers the historical `<task_id>-<file_name>` composite and long identifiers.
MAX_CONVERSATION_NOTE_ID_LENGTH = 256 + 1 + 512


def _utc_now() -> datetime:
    """Return current UTC time without timezone for database storage."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class AuthUser(SQLModel, table=True):
    """
    User account for the platform.
    Now uses Clerk as the primary identity provider.
    """

    __tablename__ = "auth_users"

    clerk_user_id: str = Field(primary_key=True, max_length=256)
    username: str = Field(index=True, unique=True, max_length=64)
    role: str = Field(default="user", max_length=16, index=True)  # "user" | "admin"
    email: str | None = Field(default=None, max_length=256, index=True)
    display_name: str | None = Field(default=None, max_length=64)

    # Token system fields
    # Six decimals keep the cost of one small model call.
    token_balance: float = Field(default=0.0, sa_column=Column(Numeric(18, 6), nullable=False, default=0.0))

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)

    # Account deletion grace period and session revocation; see app.auth.account_deletion.
    deletion_requested_at: datetime | None = Field(default=None, index=True)
    deletion_purge_after: datetime | None = Field(default=None, index=True)
    # Bumped when sessions must stop working; access tokens carry it in the `sv` claim.
    session_version: int = Field(default=0, sa_column=Column(Integer, nullable=False, server_default="0"))
    # Storage quota in bytes; NULL falls back to the default quota.
    storage_quota_bytes: int | None = Field(default=None, sa_column=Column(BigInteger, nullable=True))


class Course(SQLModel, table=True):
    """
    Top-level learning container (a university course, a book, a recorded course).

    Notes and note folders reference a course via `course_id` (nullable =
    uncategorized). `sort_order` is display order only; logical dependencies
    live in `CoursePrerequisite`.
    """

    __tablename__ = "courses"
    __table_args__ = (
        Index("ix_courses_clerk_user_sort", "clerk_user_id", "sort_order"),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    name: str = Field(max_length=256)
    sort_order: int = Field(default=0)

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)

    # Soft delete: set when the owner moves the row to the trash; see app.notes.trash.
    deleted_at: datetime | None = Field(default=None, index=True)


class CoursePrerequisite(SQLModel, table=True):
    """Directed edge: `course_id` requires `prerequisite_id` (both owned by one user)."""

    __tablename__ = "course_prerequisites"
    __table_args__ = (
        CheckConstraint("course_id <> prerequisite_id", name="ck_course_prerequisites_no_self_loop"),
    )

    course_id: str = Field(
        sa_column=Column(String, ForeignKey("courses.id", ondelete="CASCADE"), primary_key=True),
    )
    prerequisite_id: str = Field(
        sa_column=Column(
            String,
            ForeignKey("courses.id", ondelete="CASCADE"),
            primary_key=True,
            index=True,
        ),
    )
    created_at: datetime = Field(default_factory=_utc_now)


class NoteFolder(SQLModel, table=True):
    """
    Single-level folder for organizing notes or papers in the sidebar.

    `kind` separates the rows: `note` folders group notes (referenced by
    TaskJob.folder_id) and `paper` folders group papers (referenced by each
    paper's metadata). `version` counts paper-folder renames and reordering.
    """

    __tablename__ = "note_folders"
    __table_args__ = (
        Index("ix_note_folders_clerk_user_sort", "clerk_user_id", "sort_order"),
        CheckConstraint("kind IN ('note', 'paper')", name="ck_note_folders_kind"),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    name: str = Field(max_length=256)
    kind: str = Field(
        default="note",
        sa_column=Column("kind", String(16), nullable=False, server_default="note"),
    )
    version: int = Field(
        default=1,
        sa_column=Column("version", Integer, nullable=False, server_default="1"),
    )
    sort_order: int = Field(default=0)
    is_collapsed: bool = Field(default=False)
    course_id: str | None = Field(
        default=None,
        sa_column=Column(
            "course_id",
            String(256),
            ForeignKey("courses.id", name="fk_note_folders_course_id", ondelete="SET NULL"),
            index=True,
            nullable=True,
        ),
    )

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)

    # Soft delete: set when the owner moves the row to the trash; see app.notes.trash.
    deleted_at: datetime | None = Field(default=None, index=True)


class NoteTrash(SQLModel, table=True):
    """
    A note (task folder `task_id`) in the user's trash.

    Notes live in object storage and need not have a task row of their own, so their trash
    state is keyed by (user, task id) here; folders and courses carry `deleted_at` themselves.
    """

    __tablename__ = "note_trash"

    clerk_user_id: str = Field(primary_key=True, max_length=256, foreign_key="auth_users.clerk_user_id")
    task_id: str = Field(primary_key=True, max_length=256)
    deleted_at: datetime = Field(default_factory=_utc_now, index=True)


class ArtifactTrash(SQLModel, table=True):
    """A file-backed artifact (cheat sheet, Vibe Study explanation, paper translation) in the trash.

    The files stay in their user namespace while the marker exists, so restoring brings them
    back and purging deletes them; keyed by (user, kind, item id).
    """

    __tablename__ = "artifact_trash"

    clerk_user_id: str = Field(
        primary_key=True, max_length=256, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE"
    )
    kind: str = Field(primary_key=True, max_length=32)
    item_id: str = Field(primary_key=True, max_length=256)
    name: str = Field(max_length=256)
    deleted_at: datetime = Field(default_factory=_utc_now, index=True)


class StudyBranchTrash(SQLModel, table=True):
    """A hidden subtree in a note or knowledge-point tree, keyed by a unique deletion id."""

    __tablename__ = "study_branch_trash"
    __table_args__ = (
        CheckConstraint("(task_id IS NULL) <> (point_id IS NULL)", name="ck_study_branch_owner"),
        UniqueConstraint("clerk_user_id", "task_id", "node_id", name="uq_study_branch_note"),
        UniqueConstraint("clerk_user_id", "point_id", "node_id", name="uq_study_branch_point"),
    )

    id: str = Field(primary_key=True, max_length=32)
    clerk_user_id: str = Field(max_length=256, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE")
    task_id: str | None = Field(default=None, max_length=128)
    point_id: str | None = Field(default=None, foreign_key="knowledge_points.id", ondelete="CASCADE")
    node_id: str = Field(max_length=32)
    name: str = Field(max_length=160)
    deleted_at: datetime = Field(default_factory=_utc_now, index=True)


class LLMProviderConfig(SQLModel, table=True):
    """
    User-scoped LLM endpoint configuration.

    Stores connection details behind the backend GPT handler so feature routes
    only pass an endpoint id and model id, never raw API credentials.
    """

    __tablename__ = "llm_provider_configs"
    __table_args__ = (
        Index("ix_llm_provider_configs_user_provider", "clerk_user_id", "provider_id", unique=True),
        Index("ix_llm_provider_configs_user_active", "clerk_user_id", "is_active"),
        Index("ix_llm_provider_configs_deleted_at", "deleted_at", postgresql_where=text("deleted_at IS NOT NULL")),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    provider_id: str = Field(max_length=64)
    display_name: str = Field(max_length=128)
    driver: str = Field(default="openai_chat", max_length=32)
    base_url: str = Field(default="", max_length=512)
    models_url: str = Field(default="", max_length=512)
    api_key: str = Field(default="", sa_column=Column(Text(), nullable=False, default=""))
    default_model: str = Field(default="", max_length=256)
    model_ids: list[str] | None = Field(default=None, sa_column=Column(JSON_TYPE))
    is_active: bool = Field(default=False, index=True)
    # A disabled provider and its models stay out of the model pickers; the default provider is never disabled.
    enabled: bool = Field(default=True, sa_column=Column(Boolean, nullable=False, server_default=true()))
    # Position in the user's provider list; NULL keeps the default position after the explicitly ordered rows.
    sort_order: int | None = Field(default=None, sa_column=Column(Integer, nullable=True))
    deleted_at: datetime | None = Field(default=None)

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)


class PlatformProviderConfig(SQLModel, table=True):
    """The hosted edition's single administrator-managed built-in endpoint row.

    One row (primary key 1) keeps the platform endpoint configuration out of the
    per-user endpoint table, so `llm_provider_configs` keeps its foreign key to
    `auth_users` for user rows.
    """

    __tablename__ = "platform_provider_config"

    id: int = Field(default=1, primary_key=True)
    driver: str = Field(default="openai_chat", max_length=32)
    base_url: str = Field(default="", max_length=512)
    models_url: str = Field(default="", max_length=512)
    api_key: str = Field(default="", sa_column=Column(Text(), nullable=False, default=""))
    default_model: str = Field(default="", max_length=256)
    model_ids: list[str] | None = Field(default=None, sa_column=Column(JSON_TYPE))
    max_output_tokens: int = Field(default=32768)
    updated_at: datetime = Field(default_factory=_utc_now)


class AccessTokenRow(SQLModel, table=True):
    __tablename__ = "access_tokens"
    __table_args__ = (
        CheckConstraint("kind IN ('personal', 'run', 'session')", name="access_tokens_kind_check"),
        CheckConstraint("write_tier IN ('read', 'propose', 'auto')", name="access_tokens_write_tier_check"),
        CheckConstraint(
            "kind <> 'run' OR (workspace IS NOT NULL AND run_id IS NOT NULL "
            "AND execution_id IS NOT NULL AND expires_at IS NOT NULL)",
            name="access_tokens_run_check",
        ),
        CheckConstraint(
            "kind <> 'session' OR (workspaces IS NOT NULL AND run_id IS NOT NULL AND expires_at IS NOT NULL)",
            name="access_tokens_session_check",
        ),
    )

    id: str = Field(primary_key=True, max_length=64)
    clerk_user_id: str = Field(
        max_length=256, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE", index=True
    )
    kind: str = Field(max_length=16)
    name: str = Field(max_length=120)
    token_hash: str = Field(max_length=64, unique=True, repr=False)
    scopes: list[str] = Field(sa_column=Column(JSON_TYPE, nullable=False))
    write_tier: str = Field(max_length=16)
    workspace: str | None = Field(default=None, max_length=1024)
    workspaces: list[str] | None = Field(
        default=None, sa_column=Column(JSON(none_as_null=True).with_variant(JSONB(none_as_null=True), "postgresql"))
    )
    run_id: str | None = Field(default=None, max_length=64)
    execution_id: str | None = Field(default=None, max_length=64)
    created_at: datetime = Field(default_factory=_utc_now)
    expires_at: datetime | None = None
    last_used_at: datetime | None = None
    revoked_at: datetime | None = None


class AgentProfileRow(SQLModel, table=True):
    """One user's named Agent Provider, model, mode, thinking and system prompt bundle."""

    __tablename__ = "agent_profiles"

    clerk_user_id: str = Field(
        primary_key=True,
        max_length=256,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    profile_id: str = Field(primary_key=True, max_length=64)
    name: str = Field(max_length=120)
    provider_id: str = Field(max_length=64)
    # The model API connection of a `pi` profile; empty for every other Agent Provider.
    endpoint_id: str = Field(default="", max_length=64, sa_column_kwargs={"server_default": ""})
    model: str = Field(max_length=256)
    mode: str = Field(default="", max_length=128, sa_column_kwargs={"server_default": ""})
    thinking: str = Field(default="", max_length=128, sa_column_kwargs={"server_default": ""})
    system_prompt: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    updated_at: datetime = Field(default_factory=_utc_now)


class AgentProviderSettingsRow(SQLModel, table=True):
    """One user's switches for an external Agent Provider: enabled, hidden models and added models."""

    __tablename__ = "agent_provider_settings"

    clerk_user_id: str = Field(
        primary_key=True,
        max_length=256,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    provider_id: str = Field(primary_key=True, max_length=64)
    enabled: bool = Field(default=True, sa_column=Column(Boolean, nullable=False, server_default=true()))
    hidden_models: list[str] = Field(
        default_factory=list, sa_column=Column(JSON_TYPE, nullable=False, server_default=text("'[]'"))
    )
    additional_models: list[str] = Field(
        default_factory=list, sa_column=Column(JSON_TYPE, nullable=False, server_default=text("'[]'"))
    )
    updated_at: datetime = Field(default_factory=_utc_now)


class PurposeDefaultRow(SQLModel, table=True):
    """One user's default profile for a feature purpose; a null profile selects the model automatically."""

    __tablename__ = "purpose_defaults"
    __table_args__ = (
        ForeignKeyConstraint(
            ["clerk_user_id", "profile_id"],
            ["agent_profiles.clerk_user_id", "agent_profiles.profile_id"],
            name="fk_purpose_defaults_profile",
        ),
    )

    clerk_user_id: str = Field(
        primary_key=True,
        max_length=256,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    purpose: str = Field(primary_key=True, max_length=32)
    profile_id: str | None = Field(default=None, max_length=64)
    updated_at: datetime = Field(default_factory=_utc_now)


class TranscriptionSettingsRow(SQLModel, table=True):
    """One user's speech-to-text endpoint, model, language and chunking choices."""

    __tablename__ = "transcription_settings"

    clerk_user_id: str = Field(
        primary_key=True,
        max_length=256,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    endpoint_id: str = Field(max_length=64)
    model: str = Field(max_length=256)
    language: str = Field(default="", max_length=16, sa_column_kwargs={"server_default": ""})
    chunk_seconds: int | None = Field(default=None)
    parallel: int | None = Field(default=None)
    timestamps: str | None = Field(default=None, max_length=16)
    updated_at: datetime = Field(default_factory=_utc_now)


class TaskJob(SQLModel, table=True):
    """
    Task domain table for long-running jobs (slides/video/notes).

    Note: `user` is a plain string to avoid hard coupling to the auth schema.
    """

    __tablename__ = "task_jobs"
    __table_args__ = (
        Index("ix_task_jobs_clerk_user_created", "clerk_user_id", desc("created_at")),
        Index("ix_task_jobs_clerk_user_status", "clerk_user_id", "status"),
    )

    id: str = Field(primary_key=True)  # keep existing UUID string from API layer
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    type: str = Field(index=True, max_length=32)
    status: str = Field(index=True, max_length=32)

    folder_id: str | None = Field(
        default=None,
        sa_column=Column(
            "folder_id",
            String(256),
            ForeignKey("note_folders.id", name="fk_task_jobs_folder_id", ondelete="SET NULL"),
            index=True,
            nullable=True,
        ),
    )

    course_id: str | None = Field(
        default=None,
        sa_column=Column(
            "course_id",
            String(256),
            ForeignKey("courses.id", name="fk_task_jobs_course_id", ondelete="SET NULL"),
            index=True,
            nullable=True,
        ),
    )

    note_sort_order: int = Field(default=0)
    note_pinned: bool = Field(default=False)
    shared_source_task_id: str | None = Field(default=None, index=True, max_length=128)

    model: str = Field(default="", max_length=256)
    original_filename: str = Field(default="", max_length=512)
    short_id: str | None = Field(default=None, index=True, max_length=128)
    display_name: str | None = Field(default=None, index=True, max_length=256)

    progress: int = Field(default=0)
    current_step: str | None = Field(default=None, max_length=64)
    error_message: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))

    # Store task result payload as JSON when available.
    # - Postgres: JSONB
    # - SQLite: JSON (stored as TEXT under the hood)
    result: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE))

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)


class ChatNoteConflict(SQLModel, table=True):
    """Ownership of a legacy Chat key: the one document that claimed it, or null once it is blocked."""

    __tablename__ = "chat_note_conflicts"
    clerk_user_id: str = Field(primary_key=True, max_length=256)
    fingerprint: str = Field(primary_key=True, max_length=64)
    owner: str | None = Field(default=None, max_length=64)


class ChatConversation(SQLModel, table=True):
    """
    Chat conversation table - stores conversation metadata.
    Messages are stored separately in ChatMessage table.

    Note: `user` is a plain string to avoid hard coupling to the auth schema.
    """

    __tablename__ = "chat_conversations"
    __table_args__ = (
        Index("ix_chat_conversations_user_updated", "clerk_user_id", desc("updated_at")),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    title: str = Field(default="New Chat", max_length=256)
    # No btree index on note_id: a maximum-length multibyte identifier exceeds the btree entry limit.
    note_id: str | None = Field(default=None, max_length=MAX_CONVERSATION_NOTE_ID_LENGTH)
    # Old file keys await a storage scan. Ambiguous keys keep their original value for recovery.
    legacy_note_state: str | None = Field(default=None, max_length=10)
    # Chat model selected for this conversation; restored when the conversation is reopened.
    model: str | None = Field(default=None, max_length=256)
    # Source of the selected model: an Endpoint id or `agent:<provider_id>`; see app.llm.model_source.
    provider: str | None = Field(default=None, max_length=128)
    # Thinking effort selected for the model; empty means the model default.
    thinking: str | None = Field(default=None, max_length=32)
    # Notes and courses pinned as selected sources for this conversation.
    resource_scope: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE))
    # Per-conversation instruction overriding the user's stored chat instruction.
    custom_instruction: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)

    # Soft delete: set when the owner moves the conversation to the trash; see app.notes.trash.
    deleted_at: datetime | None = Field(default=None, index=True)


class AgentTurnRow(SQLModel, table=True):
    __tablename__ = "agent_turns"
    __table_args__ = (
        CheckConstraint(
            "status IN ('queued', 'running', 'completed', 'stopped', 'failed')", name="agent_turns_status_check"
        ),
        Index(
            "uq_agent_turns_active_session",
            "session_id",
            unique=True,
            postgresql_where=text("status IN ('queued', 'running')"),
            sqlite_where=text("status IN ('queued', 'running')"),
        ),
        Index("ix_agent_turns_lost_session", "session_id", postgresql_where=text("lost")),
    )

    id: str = Field(primary_key=True, max_length=64)
    session_id: str = Field(max_length=64)
    conversation_id: str | None = Field(
        default=None, max_length=64, foreign_key="chat_conversations.id", ondelete="CASCADE", index=True
    )
    clerk_user_id: str = Field(
        max_length=256, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE", index=True
    )
    kind: str = Field(max_length=32)
    provider: str = Field(max_length=64)
    status: str = Field(max_length=16)
    owner: str | None = Field(default=None, max_length=128)
    lost: bool = Field(default=False, sa_column_kwargs={"server_default": false()})
    request: dict[str, Any] = Field(sa_column=Column(JSON_TYPE, nullable=False))
    result: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE))
    created_at: datetime = Field(sa_column_kwargs={"server_default": text("CURRENT_TIMESTAMP")})
    started_at: datetime | None = None
    heartbeat_at: datetime | None = None
    finished_at: datetime | None = Field(default=None, index=True)


class AgentTurnEventRow(SQLModel, table=True):
    __tablename__ = "agent_turn_events"

    turn_id: str = Field(primary_key=True, max_length=64, foreign_key="agent_turns.id", ondelete="CASCADE")
    seq: int = Field(primary_key=True)
    event: dict[str, Any] = Field(sa_column=Column(JSON_TYPE, nullable=False))


class ChatUserInstruction(SQLModel, table=True):
    """One user's custom instruction applied to chat turns when no request or conversation override is set."""

    __tablename__ = "chat_user_instructions"

    clerk_user_id: str = Field(
        primary_key=True,
        max_length=256,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    instruction: str = Field(sa_column=Column(Text(), nullable=False))
    updated_at: datetime = Field(default_factory=_utc_now)


class ChatMessage(SQLModel, table=True):
    """
    Individual chat messages. Each message belongs to a conversation.

    Note: `user` is duplicated for direct user-scoped queries without joins.
    """

    __tablename__ = "chat_messages"
    __table_args__ = (
        Index("ix_chat_messages_conv_created", "conversation_id", "created_at"),
        Index("ix_chat_messages_conv_parent", "conversation_id", "parent_id"),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    conversation_id: str = Field(
        sa_column=Column(
            "conversation_id",
            String(64),
            ForeignKey("chat_conversations.id", name="fk_chat_messages_conversation_id", ondelete="CASCADE"),
            index=True,
            nullable=False,
        )
    )
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    role: str = Field(max_length=16)  # "user" | "assistant" | "system"
    # The message this one answers; siblings sharing a parent are alternative branches of the same turn.
    parent_id: str | None = Field(default=None, max_length=64)
    content: str = Field(default="", sa_column=Column(Text(), nullable=False, default=""))

    # Optional metadata for assistant messages
    model: str | None = Field(default=None, max_length=256)
    provider: str | None = Field(default=None, max_length=128)
    quoted_text: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))

    # Flexible metadata storage (token counts, timing, etc.)
    # Note: "metadata" is reserved by SQLAlchemy, so we use "extra_metadata"
    extra_metadata: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE))

    # Feedback on an assistant reply: "up" or "down", with an optional one-line reason.
    feedback_rating: str | None = Field(default=None, max_length=8)
    feedback_reason: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))

    created_at: datetime = Field(default_factory=_utc_now, index=True)


class TokenTransaction(SQLModel, table=True):
    """
    Token transaction record for audit and history tracking.

    Tracks all token movements:
    - Positive amounts: subscription credits, manual additions
    - Negative amounts: document parsing (-50), image analysis (-1), chat (-5)
    """

    __tablename__ = "token_transactions"

    id: int | None = Field(default=None, primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    amount: float = Field(sa_column=Column(Numeric(18, 6), nullable=False))  # Positive = credit, Negative = debit
    transaction_type: str = Field(max_length=32)  # subscription, document, image, chat
    description: str | None = Field(default=None, max_length=512)

    created_at: datetime = Field(default_factory=_utc_now, index=True)

    # Stripe integration — unique constraint enforces idempotency at DB level
    stripe_payment_id: str | None = Field(default=None, max_length=256, unique=True)
    # Usage settlement key — one ledger row per gateway call or runtime operation
    idempotency_key: str | None = Field(default=None, max_length=256, unique=True)

    # Token usage tracking fields
    model: str | None = Field(default=None, max_length=256)
    prompt_tokens: int | None = Field(default=None)
    completion_tokens: int | None = Field(default=None)
    extra_metadata: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column("metadata", JSON_TYPE, nullable=True),
    )

    __table_args__ = (
        Index(
            "ix_token_transactions_gateway_compat_reserve_created_at",
            "created_at",
            postgresql_where=text("transaction_type = 'gateway_compat_reserve'"),
        ),
    )


class UsageEvent(SQLModel, table=True):
    """One metered gateway call; `call_id` makes every write of the call idempotent."""

    __tablename__ = "usage_events"

    call_id: str = Field(primary_key=True, max_length=128)
    clerk_user_id: str = Field(max_length=256)
    purpose: str = Field(max_length=32)
    plugin: str = Field(default="", max_length=64)
    provider: str = Field(default="", max_length=64)  # agent harness
    endpoint: str = Field(default="", max_length=64)  # model API connection
    capability: str = Field(default="", max_length=32)
    model: str = Field(default="", max_length=256)
    task_id: str | None = Field(default=None, max_length=256, index=True)
    unit: str = Field(default="tokens", max_length=16)
    quantity: float = Field(default=0, sa_column=Column(Numeric(18, 3), nullable=False))
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    amount: float = Field(default=0, sa_column=Column(Numeric(18, 6), nullable=False))  # credits charged
    status: str = Field(max_length=16)
    estimated: bool = False
    created_at: datetime = Field(default_factory=_utc_now)

    __table_args__ = (Index("ix_usage_events_user_created_at", "clerk_user_id", "created_at"),)


class NoteShare(SQLModel, table=True):
    """
    Public sharing settings for a note/task folder.

    Each source task can have at most one active share record.
    """

    __tablename__ = "note_shares"
    __table_args__ = (
        Index("ix_note_shares_owner_active", "owner_clerk_user_id", "is_active"),
    )

    token: str = Field(default_factory=lambda: secrets.token_urlsafe(32), unique=True, index=True, max_length=64)
    visit_count: int = Field(default=0)
    last_visited_at: datetime | None = None
    source_task_id: str = Field(primary_key=True, max_length=128)
    owner_clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    is_active: bool = Field(default=False, index=True)
    expires_at: datetime | None = Field(default=None, index=True)

    created_at: datetime = Field(default_factory=_utc_now, index=True)
    updated_at: datetime = Field(default_factory=_utc_now, index=True)


class KnowledgePointRow(SQLModel, table=True):
    """
    A term the user is learning, with its mastery state and review schedule.

    `term_key` is the normalized identity of `term`; one user has one point per key.
    Domain behavior lives in `app.learning`.
    """

    __tablename__ = "knowledge_points"
    __table_args__ = (
        UniqueConstraint("clerk_user_id", "term_key", name="uq_knowledge_points_user_term"),
        CheckConstraint("length(trim(term)) BETWEEN 1 AND 256", name="knowledge_points_term_check"),
        CheckConstraint("length(term_key) BETWEEN 1 AND 1024", name="knowledge_points_term_key_check"),
        CheckConstraint("kind IN ('memory', 'concept', 'procedure', 'design')", name="knowledge_points_kind_check"),
        CheckConstraint("length(definition) <= 2000", name="knowledge_points_definition_check"),
        CheckConstraint(
            "definition_source IN ('user', 'note', 'wikipedia')", name="knowledge_points_definition_source_check"
        ),
        CheckConstraint("length(tags) <= 512", name="knowledge_points_tags_check"),
        CheckConstraint("mastery BETWEEN 0 AND 100", name="knowledge_points_mastery_check"),
        CheckConstraint("mastery_source IN ('computed', 'manual')", name="knowledge_points_mastery_source_check"),
        CheckConstraint(
            "writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')",
            name="knowledge_points_writer_type_check",
        ),
        Index("ix_knowledge_points_clerk_user_course", "clerk_user_id", "course_id"),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    term: str = Field(max_length=256)
    term_key: str = Field(max_length=1024)
    kind: str = Field(default="concept", max_length=16)
    definition: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    aliases: str = Field(default="[]", sa_column=Column(Text, nullable=False, server_default="[]"))
    source_url: str | None = Field(default=None, sa_column=Column(Text))
    definition_source: str = Field(default="user", sa_column=Column(Text, nullable=False, server_default="user"))
    source_task_id: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    explanation_key: str = Field(default_factory=lambda: str(uuid4()))
    # The course a card was imported into, or None when it belongs to no course.
    course_id: str | None = Field(default=None, max_length=256)
    # Space-separated Anki-style tags carried by an imported card.
    tags: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))

    # Writer and write group of the most recent change to the term, kind or definition.
    writer_type: str | None = Field(default=None, max_length=16)
    writer_id: str | None = Field(default=None, max_length=256)
    run_id: str | None = Field(default=None, max_length=256)
    group_id: str | None = Field(default=None, max_length=64)

    mastery: int = Field(default=0)
    mastery_source: str = Field(default="computed", max_length=16)
    reset_at: datetime | None = Field(default=None)
    review_step: int = Field(default=-1)
    next_review_at: datetime | None = Field(default=None)

    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)

    # Soft delete: set when the owner moves the point to the trash; see app.notes.trash.
    deleted_at: datetime | None = Field(default=None, index=True)


class KnowledgeSuggestionRow(SQLModel, table=True):
    __tablename__ = "knowledge_suggestions"
    __table_args__ = (
        UniqueConstraint("clerk_user_id", "term_key", name="uq_knowledge_suggestions_user_term"),
        CheckConstraint("kind IN ('memory', 'concept', 'procedure', 'design')", name="knowledge_suggestions_kind_check"),
        CheckConstraint("state IN ('suggested', 'accepted', 'ignored')", name="knowledge_suggestions_state_check"),
        CheckConstraint(
            "definition_source IN ('user', 'note', 'wikipedia')", name="knowledge_suggestions_definition_source_check"
        ),
        Index("ix_knowledge_suggestions_user_created", "clerk_user_id", "created_at", "id"),
    )

    id: str = Field(primary_key=True, sa_type=Text)
    clerk_user_id: str = Field(sa_type=Text, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE")
    term: str = Field(sa_type=Text)
    term_key: str = Field(sa_type=Text)
    kind: str = Field(sa_type=Text)
    definition: str = Field(sa_type=Text)
    aliases: str = Field(default="[]", sa_column=Column(Text, nullable=False, server_default="[]"))
    source_url: str | None = Field(default=None, sa_type=Text)
    definition_source: str = Field(default="note", sa_column=Column(Text, nullable=False, server_default="note"))
    source_task_id: str = Field(sa_type=Text)
    state: str = Field(default="suggested", sa_column=Column(Text, nullable=False, server_default="suggested"))
    created_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )
    updated_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class KnowledgeNoteScanRow(SQLModel, table=True):
    __tablename__ = "knowledge_note_scans"

    clerk_user_id: str = Field(primary_key=True, sa_type=Text, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE")
    task_id: str = Field(primary_key=True, sa_type=Text)
    seen: str = Field(default="{}", sa_column=Column(Text, nullable=False, server_default="{}"))
    meanings: str = Field(default="{}", sa_column=Column(Text, nullable=False, server_default="{}"))
    pending: str | None = Field(default=None, sa_type=Text)
    enabled: bool = Field(default=True, sa_column=Column(Boolean, nullable=False, server_default=true()))
    updated_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class TermLookupRow(SQLModel, table=True):
    __tablename__ = "term_lookups"

    title_key: str = Field(primary_key=True, sa_type=Text)
    language: str = Field(primary_key=True, sa_type=Text)
    payload: str = Field(sa_type=Text)
    fetched_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class KnowledgeRelationRow(SQLModel, table=True):
    """
    A relation between two knowledge points of one user: suggested, accepted or rejected.

    The meaning of each column and the rules of every write live in `app.learning.relations`.
    """

    __tablename__ = "knowledge_relations"
    __table_args__ = (
        CheckConstraint("from_id <> to_id", name="ck_knowledge_relations_no_self_loop"),
        CheckConstraint("kind IN ('prerequisite', 'contains', 'similar')", name="ck_knowledge_relations_kind"),
        CheckConstraint("state IN ('suggested', 'accepted', 'rejected')", name="ck_knowledge_relations_state"),
        CheckConstraint("source IN ('manual', 'model')", name="ck_knowledge_relations_source"),
        # `similar` is ordered by code point, as Python compares; SQLite compares that way by default.
        CheckConstraint(
            "kind <> 'similar' OR from_id < to_id COLLATE \"C\"", name="ck_knowledge_relations_similar_order"
        ).ddl_if(dialect="postgresql"),
        CheckConstraint("kind <> 'similar' OR from_id < to_id", name="ck_knowledge_relations_similar_order").ddl_if(
            dialect="sqlite"
        ),
        CheckConstraint("confidence BETWEEN 0 AND 100", name="ck_knowledge_relations_confidence"),
        CheckConstraint("length(quote) BETWEEN 1 AND 500", name="ck_knowledge_relations_quote"),
        CheckConstraint(
            "(source = 'model' AND confidence IS NOT NULL AND quote IS NOT NULL AND quote_task_id IS NOT NULL)"
            " OR (source = 'manual' AND confidence IS NULL AND quote IS NULL AND quote_task_id IS NULL)",
            name="ck_knowledge_relations_provenance",
        ),
    )

    from_id: str = Field(
        sa_column=Column(String, ForeignKey("knowledge_points.id", ondelete="CASCADE"), primary_key=True),
    )
    to_id: str = Field(
        sa_column=Column(
            String,
            ForeignKey("knowledge_points.id", ondelete="CASCADE"),
            primary_key=True,
            index=True,
        ),
    )
    kind: str = Field(primary_key=True)
    state: str
    source: str
    confidence: int | None = None
    quote: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    quote_task_id: str | None = None
    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)


class KnowledgeRelationTrash(SQLModel, table=True):
    """An accepted relation the user deleted, whole, so a restore brings back its source and quote."""

    __tablename__ = "knowledge_relation_trash"

    id: str = Field(primary_key=True, max_length=32)
    clerk_user_id: str = Field(
        max_length=256, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE", index=True
    )
    from_id: str = Field(foreign_key="knowledge_points.id", ondelete="CASCADE", index=True)
    to_id: str = Field(foreign_key="knowledge_points.id", ondelete="CASCADE", index=True)
    kind: str
    source: str
    confidence: int | None = None
    quote: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    quote_task_id: str | None = None
    # What the trash list shows, e.g. "Vector → Matrix".
    name: str = Field(sa_column=Column(Text, nullable=False))
    deleted_at: datetime = Field(default_factory=_utc_now, index=True)


class KnowledgeAnswerRow(SQLModel, table=True):
    """One answered question: the evidence behind a knowledge point's mastery."""

    __tablename__ = "knowledge_answers"
    __table_args__ = (
        Index("ix_knowledge_answers_point_answered", "point_id", "answered_at"),
        CheckConstraint(
            "question_type IN ('choice', 'numeric', 'open')", name="knowledge_answers_question_type_check"
        ),
        CheckConstraint("grade IN ('again', 'hard', 'good', 'easy')", name="knowledge_answers_grade_check"),
        CheckConstraint(
            "error_cause IS NULL OR error_cause IN "
            "('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')",
            name="knowledge_answers_error_cause_check",
        ),
        CheckConstraint("error_cause IS NULL OR NOT correct", name="ck_knowledge_answers_cause_only_when_wrong"),
        CheckConstraint(
            "writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')",
            name="knowledge_answers_writer_type_check",
        ),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    point_id: str = Field(
        sa_column=Column(String(), ForeignKey("knowledge_points.id", ondelete="CASCADE"), nullable=False)
    )
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")

    question_type: str = Field(max_length=16)
    stem: str = Field(sa_column=Column(Text(), nullable=False))
    expected_answer: str = Field(sa_column=Column(Text(), nullable=False))
    user_answer: str = Field(sa_column=Column(Text(), nullable=False))
    correct: bool
    grade: str = Field(max_length=16)
    error_cause: str | None = Field(default=None, max_length=32)

    task_id: str | None = Field(default=None, max_length=256)
    source_sentence: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    source_start: int | None = Field(default=None)
    source_end: int | None = Field(default=None)

    fingerprint: str = Field(max_length=64)
    answered_at: datetime
    voided_at: datetime | None = Field(default=None)

    # Writer and write group that recorded this answer.
    writer_type: str | None = Field(default=None, max_length=16)
    writer_id: str | None = Field(default=None, max_length=256)
    run_id: str | None = Field(default=None, max_length=256)
    group_id: str | None = Field(default=None, max_length=64)


class KnowledgeReviewRow(SQLModel, table=True):
    """One graded review-session card. Its id is the presentation id that makes a repeat submit idempotent."""

    __tablename__ = "knowledge_reviews"
    __table_args__ = (
        CheckConstraint("grade IN ('again', 'hard', 'good', 'easy')", name="knowledge_reviews_grade_check"),
        CheckConstraint("review_step >= 0", name="knowledge_reviews_step_check"),
        Index("ix_knowledge_reviews_clerk_user_reviewed", "clerk_user_id", "reviewed_at"),
        Index("ix_knowledge_reviews_point_id", "point_id"),
    )

    id: str = Field(primary_key=True)
    point_id: str | None = Field(
        default=None,
        sa_column=Column(String(), ForeignKey("knowledge_points.id", ondelete="SET NULL"), nullable=True),
    )
    clerk_user_id: str = Field(max_length=256, foreign_key="auth_users.clerk_user_id")
    grade: str = Field(max_length=16)
    reviewed_at: datetime
    review_step: int
    next_review_at: datetime | None = Field(default=None)
    was_new: bool = Field(default=False, sa_column=Column(Boolean(), nullable=False, server_default=false()))


class KnowledgeImportRow(SQLModel, table=True):
    """One confirmed card import receipt. Replaying the same import returns its stored result."""

    __tablename__ = "knowledge_imports"

    clerk_user_id: str = Field(
        max_length=256,
        primary_key=True,
        foreign_key="auth_users.clerk_user_id",
        ondelete="CASCADE",
    )
    import_id: str = Field(max_length=64, primary_key=True)
    request_digest: str = Field(sa_column=Column(Text(), nullable=False))
    result: str = Field(sa_column=Column(Text(), nullable=False))
    created_at: datetime = Field(default_factory=_utc_now)


class KnowledgeChangeRow(SQLModel, table=True):
    """One undoable edit or merge of knowledge points, with the before and after values."""

    __tablename__ = "knowledge_changes"
    __table_args__ = (
        CheckConstraint("kind IN ('edit', 'merge')", name="knowledge_changes_kind_check"),
        CheckConstraint(
            "writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')",
            name="knowledge_changes_writer_type_check",
        ),
        Index("ix_knowledge_changes_user_kind_deleted", "clerk_user_id", "kind", "deleted_at"),
    )

    id: str = Field(primary_key=True, sa_type=Text)
    clerk_user_id: str = Field(sa_type=Text, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE")
    kind: str = Field(sa_type=Text)
    name: str = Field(sa_type=Text)
    payload: str = Field(sa_type=Text)
    writer_type: str | None = Field(default=None, max_length=16)
    writer_id: str | None = Field(default=None, max_length=256)
    run_id: str | None = Field(default=None, max_length=256)
    group_id: str | None = Field(default=None, max_length=64)
    deleted_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class QuizSetRow(SQLModel, table=True):
    """One generated end-of-chapter quiz of a note; domain behavior lives in `app.learning`."""

    __tablename__ = "quiz_sets"
    __table_args__ = (
        CheckConstraint("chapter_index IS NULL OR chapter_index >= 0", name="quiz_sets_chapter_index_check"),
        CheckConstraint("dropped >= 0", name="quiz_sets_dropped_check"),
        Index("ix_quiz_sets_clerk_user_task", "clerk_user_id", "task_id"),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    clerk_user_id: str = Field(max_length=256, foreign_key="auth_users.clerk_user_id")
    task_id: str = Field(max_length=256)
    # None while the note has no chapter the set belongs to.
    chapter_index: int | None = Field(default=None)
    chapter_title: str = Field(sa_column=Column(Text(), nullable=False))
    chapter_digest: str = Field(sa_column=Column(Text(), nullable=False))
    # The title and digest of the chapter the set was last placed in.
    placed_title: str = Field(sa_column=Column(Text(), nullable=False))
    placed_digest: str = Field(sa_column=Column(Text(), nullable=False))
    # JSON array of [title, digest] pairs: every chapter of the note when the set was placed.
    placed_outline: str = Field(sa_column=Column(Text(), nullable=False))
    # JSON object of the worked example.
    example: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    dropped: int = Field(default=0)
    model: str = Field(sa_column=Column(Text(), nullable=False))
    created_at: datetime = Field(default_factory=_utc_now)


class QuizQuestionRow(SQLModel, table=True):
    """One quiz question with its answer key and, once closed, how it was settled."""

    __tablename__ = "quiz_questions"
    __table_args__ = (
        CheckConstraint("stage IN ('completion', 'variation')", name="quiz_questions_stage_check"),
        CheckConstraint("question_type IN ('choice', 'numeric', 'open')", name="quiz_questions_question_type_check"),
        CheckConstraint(
            "error_cause IS NULL OR error_cause IN "
            "('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')",
            name="quiz_questions_error_cause_check",
        ),
        CheckConstraint(
            "error_cause IS NULL OR (correct IS NOT NULL AND NOT correct)",
            name="ck_quiz_questions_cause_only_when_wrong",
        ),
        CheckConstraint("answered_at IS NULL OR revealed_at IS NULL", name="ck_quiz_questions_closed_once"),
        CheckConstraint(
            "answered_at IS NULL OR (user_answer IS NOT NULL AND correct IS NOT NULL)",
            name="ck_quiz_questions_answer_complete",
        ),
    )

    id: str = Field(default_factory=lambda: str(uuid4()), primary_key=True)
    set_id: str = Field(
        sa_column=Column(String(), ForeignKey("quiz_sets.id", ondelete="CASCADE"), nullable=False, index=True)
    )
    clerk_user_id: str = Field(max_length=256, foreign_key="auth_users.clerk_user_id")
    task_id: str = Field(max_length=256)
    position: int
    stage: str = Field(max_length=16)
    question_type: str = Field(max_length=16)
    stem: str = Field(sa_column=Column(Text(), nullable=False))
    # JSON array of {label, text}.
    options: str = Field(default="[]", sa_column=Column(Text(), nullable=False, server_default="[]"))
    expected_answer: str = Field(sa_column=Column(Text(), nullable=False))
    decimals: int | None = Field(default=None)
    # Decimal as text, which every backend returns digit for digit.
    tolerance: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    explanation: str = Field(sa_column=Column(Text(), nullable=False))
    # JSON array of strings.
    key_points: str = Field(default="[]", sa_column=Column(Text(), nullable=False, server_default="[]"))
    source_sentence: str = Field(sa_column=Column(Text(), nullable=False))
    source_start: int
    source_end: int
    point_id: str | None = Field(
        default=None,
        sa_column=Column(String(), ForeignKey("knowledge_points.id", ondelete="SET NULL"), nullable=True, index=True),
    )

    answered_at: datetime | None = Field(default=None)
    revealed_at: datetime | None = Field(default=None)
    voided_at: datetime | None = Field(default=None)
    user_answer: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    correct: bool | None = Field(default=None)
    reason: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    error_cause: str | None = Field(default=None, max_length=32)
    feedback: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    answer_id: str | None = Field(
        default=None,
        sa_column=Column(String(), ForeignKey("knowledge_answers.id", ondelete="SET NULL"), nullable=True),
    )


class NoteSearchDocument(SQLModel, table=True):
    """Search projection for one user-owned note, including deletion tombstones."""

    __tablename__ = "note_search_documents"
    username: str = Field(primary_key=True, max_length=256)
    task_id: str = Field(primary_key=True, max_length=256)
    file_name: str = Field(max_length=512)
    title: str = Field(max_length=512)
    heading: str | None = Field(default=None, max_length=200)
    note_type: str = Field(max_length=16)
    content: str = Field(sa_column=Column(Text(), nullable=False))
    search_text: str = Field(sa_column=Column(Text(), nullable=False))
    deleted: bool = Field(default=False)
    dirty: bool = Field(default=False)
    backfill_failed_at: int | None = Field(default=None, sa_column=Column(BigInteger(), nullable=True))
    # Epoch seconds of the note's last write; search ranks recently modified notes first.
    modified_at: int = Field(default=0, sa_column=Column(BigInteger(), nullable=False, server_default="0"))


class NoteSearchState(SQLModel, table=True):
    """Durable completion marker for the initial historical index build."""

    __tablename__ = "note_search_states"
    username: str = Field(primary_key=True, max_length=256)
    ready: bool = Field(default=False)


class NoteReadingProgressRow(SQLModel, table=True):
    """How far one user has read one note or paper; domain behavior lives in `app.learning`."""

    __tablename__ = "note_reading_progress"
    __table_args__ = (
        CheckConstraint("furthest_permille BETWEEN 0 AND 1000", name="note_reading_progress_furthest_check"),
    )

    clerk_user_id: str = Field(primary_key=True, max_length=256, foreign_key="auth_users.clerk_user_id")
    task_id: str = Field(primary_key=True)
    furthest_permille: int = Field(default=0)
    linked_at: datetime | None = Field(default=None)
    updated_at: datetime = Field(default_factory=_utc_now)
    note_digest: str = Field(default="", sa_column=Column(Text(), nullable=False))
    chapters_digest: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    # JSON `[[title_mark, digest], ...]` of the chapters the note had when last placed.
    outline: str = Field(default="[]", sa_column=Column(Text(), nullable=False, server_default="[]"))


class NoteChapterProgressRow(SQLModel, table=True):
    """One H2 section of a note: its aggregated progress, title and knowledge points."""

    __tablename__ = "note_chapter_progress"
    __table_args__ = (
        CheckConstraint("chapter_index >= 0", name="note_chapter_progress_index_check"),
        CheckConstraint("length(title) <= 200", name="note_chapter_progress_title_check"),
        CheckConstraint("read_permille BETWEEN 0 AND 1000", name="note_chapter_progress_read_check"),
    )

    clerk_user_id: str = Field(primary_key=True, max_length=256, foreign_key="auth_users.clerk_user_id")
    task_id: str = Field(primary_key=True)
    chapter_index: int = Field(primary_key=True)
    title: str = Field(default="")
    read_permille: int = Field(default=0)
    # JSON array of knowledge point ids.
    point_ids: str = Field(default="[]", sa_column=Column(Text(), nullable=False, server_default="[]"))
    manual_complete: bool = Field(default=False)


class NoteChapterReadRow(SQLModel, table=True):
    """An independent read that can move between chapters or await its text's return."""

    __tablename__ = "note_chapter_reads"
    __table_args__ = (
        ForeignKeyConstraint(
            ["clerk_user_id", "task_id"],
            ["note_reading_progress.clerk_user_id", "note_reading_progress.task_id"],
            ondelete="CASCADE",
        ),
        CheckConstraint("read_no >= 0", name="note_chapter_reads_no_check"),
        CheckConstraint("chapter_index >= 0", name="note_chapter_reads_index_check"),
        CheckConstraint("length(title) <= 200", name="note_chapter_reads_title_check"),
        CheckConstraint("read_permille BETWEEN 0 AND 1000", name="note_chapter_reads_read_check"),
    )

    clerk_user_id: str = Field(primary_key=True, max_length=256)
    task_id: str = Field(primary_key=True)
    read_no: int = Field(primary_key=True)
    chapter_index: int | None = Field(default=None)
    origin_digest: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    read_permille: int = Field(default=0, sa_column=Column(Integer(), nullable=False, server_default="0"))
    manual_complete: bool = Field(default=False, sa_column=Column(Boolean(), nullable=False, server_default=false()))
    title: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    digest: str = Field(default="", sa_column=Column(Text(), nullable=False, server_default=""))
    outline: str = Field(default="[]", sa_column=Column(Text(), nullable=False, server_default="[]"))


class AccountExport(SQLModel, table=True):
    """One user-requested data export archive and its one-time download link.

    The task row (`task_jobs`) owns the async generation state; this row stores the archive
    metadata and the hash of the active download token once the worker finishes.
    """

    __tablename__ = "account_exports"
    __table_args__ = (
        Index("ix_account_exports_user_created", "clerk_user_id", desc("created_at")),
    )

    id: str = Field(primary_key=True, max_length=64)
    task_id: str = Field(max_length=64, unique=True, index=True)
    clerk_user_id: str = Field(index=True, max_length=256, foreign_key="auth_users.clerk_user_id")
    issuer: str = Field(default="", max_length=512)
    username: str = Field(max_length=64)
    file_name: str = Field(max_length=256)
    size_bytes: int = Field(default=0, sa_column=Column(BigInteger(), nullable=False, server_default="0"))
    manifest_version: int = Field(default=1)
    # JSON object serialized as text so both persistence backends store it identically.
    counts: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    created_at: datetime = Field(default_factory=_utc_now, index=True)
    completed_at: datetime | None = Field(default=None)
    expires_at: datetime | None = Field(default=None, index=True)
    download_token_hash: str | None = Field(default=None, max_length=64)
    download_token_expires_at: datetime | None = Field(default=None)
    downloaded_at: datetime | None = Field(default=None)


class ArtifactRow(SQLModel, table=True):
    """Immutable artifact version registered for one workspace.

    A task directory is a workspace. Each write appends a new immutable version;
    ``artifact_heads`` points at the current accepted version. Content lives in
    object storage through ``UniversalFileHandler`` and is referenced by
    ``content_ref`` (structured artifacts by version; binary content by hash).
    """

    __tablename__ = "artifacts"
    __table_args__ = (
        UniqueConstraint("workspace", "kind", "key", "version", name="uq_artifacts_workspace_kind_key_version"),
        Index("ix_artifacts_workspace_kind_key", "workspace", "kind", "key"),
        CheckConstraint(
            "status IN ('staged', 'accepted', 'rejected', 'superseded')",
            name="artifacts_status_check",
        ),
    )

    id: str = Field(primary_key=True, max_length=64)
    workspace: str = Field(sa_column=Column(Text(), nullable=False))
    kind: str = Field(max_length=128, nullable=False)
    key: str = Field(sa_column=Column(Text(), nullable=False))
    version: int = Field(sa_column=Column(Integer(), nullable=False))
    content_ref: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE, nullable=True))
    schema_version: int = Field(default=1, sa_column=Column(Integer(), nullable=False))
    status: str = Field(default="staged", max_length=16, nullable=False)
    validation_report: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON_TYPE, nullable=True))
    producer: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    input_lineage: dict[str, Any] | list[Any] | None = Field(default=None, sa_column=Column(JSON_TYPE, nullable=True))
    params_hash: str | None = Field(default=None, max_length=128, nullable=True)
    created_at: datetime = Field(default_factory=_utc_now, nullable=False)
    updated_at: datetime = Field(default_factory=_utc_now, nullable=False)


class ArtifactHeadRow(SQLModel, table=True):
    """Current accepted version of one artifact key in a workspace."""

    __tablename__ = "artifact_heads"
    __table_args__ = (
        Index("ix_artifact_heads_workspace_kind", "workspace", "kind"),
    )

    workspace: str = Field(sa_column=Column(Text(), primary_key=True))
    kind: str = Field(sa_column=Column(String(128), primary_key=True))
    key: str = Field(sa_column=Column(Text(), primary_key=True))
    artifact_id: str = Field(
        sa_column=Column(String(64), ForeignKey("artifacts.id", ondelete="CASCADE"), nullable=False)
    )
    version: int = Field(sa_column=Column(Integer(), nullable=False))
    updated_at: datetime = Field(default_factory=_utc_now, nullable=False)


class PluginDocumentRow(SQLModel, table=True):
    """One user's index entry for a plugin artifact whose links determine inherited trash state."""

    __tablename__ = "plugin_documents"
    __table_args__ = (
        UniqueConstraint("clerk_user_id", "kind", "key", name="uq_plugin_documents_user_kind_key"),
    )

    id: str = Field(default_factory=lambda: uuid4().hex, primary_key=True, sa_type=Text)
    clerk_user_id: str = Field(sa_type=Text, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE")
    kind: str = Field(max_length=128)
    key: str = Field(max_length=128)
    name: str = Field(max_length=256)
    created_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )
    updated_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )
    deleted_at: datetime | None = Field(default=None, sa_column=Column(DateTime(timezone=True), index=True))


class PluginDocumentLinkRow(SQLModel, table=True):
    """A link records its source point when a merge creates it so undo can remove it selectively."""

    __tablename__ = "plugin_document_links"
    __table_args__ = (
        CheckConstraint("target_type IN ('note', 'point', 'course')", name="plugin_document_links_target_type_check"),
        Index("ix_plugin_document_links_target", "target_type", "target_id"),
    )

    document_id: str = Field(primary_key=True, sa_type=Text, foreign_key="plugin_documents.id", ondelete="CASCADE")
    target_type: str = Field(primary_key=True, max_length=16)
    target_id: str = Field(primary_key=True, max_length=256)
    merged_from: str | None = Field(default=None, max_length=256)


class PluginSetting(SQLModel, table=True):
    """A user's explicit choice overrides the plugin's default."""

    __tablename__ = "plugin_settings"

    clerk_user_id: str = Field(
        primary_key=True, sa_type=Text, foreign_key="auth_users.clerk_user_id", ondelete="CASCADE"
    )
    plugin_id: str = Field(primary_key=True, max_length=64)
    enabled: bool
    updated_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class PluginTitle(SQLModel, table=True):
    """The localized names a plugin declared when it last saved a document."""

    __tablename__ = "plugin_titles"

    plugin_id: str = Field(primary_key=True, max_length=64)
    titles: dict[str, str] = Field(sa_column=Column(JSON_TYPE, nullable=False))
    updated_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )


class PluginEventRecord(SQLModel, table=True):
    """Delivery of account.purged must outlive the account row."""

    __tablename__ = "plugin_events"
    __table_args__ = (
        Index("ix_plugin_events_plugin_user_id", "plugin_id", "clerk_user_id", "id"),
        Index("ix_plugin_events_next_attempt_at", "next_attempt_at", postgresql_where=text("failed_at IS NULL")),
    )

    id: int | None = Field(default=None, sa_column=Column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True))
    clerk_user_id: str = Field(sa_type=Text)
    plugin_id: str = Field(max_length=64)
    event: str = Field(max_length=32)
    payload: dict[str, Any] = Field(sa_column=Column(JSON_TYPE, nullable=False))
    created_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )
    attempts: int = Field(default=0, sa_column=Column(Integer, nullable=False, server_default="0"))
    next_attempt_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    )
    last_error: str | None = Field(default=None, sa_type=Text)
    failed_at: datetime | None = Field(default=None, sa_column=Column(DateTime(timezone=True)))


class OpRecordRow(SQLModel, table=True):
    """One artifact write checkpoint: who wrote which artifact version for which operation group."""

    __tablename__ = "op_records"
    __table_args__ = (
        CheckConstraint(
            "writer_type IN ('user', 'run', 'plugin')",
            name="op_records_writer_type_check",
        ),
        Index("ix_op_records_workspace_created", "workspace", "created_at"),
        Index("ix_op_records_group_id", "group_id"),
        Index("ix_op_records_artifact_id", "artifact_id"),
    )

    id: str = Field(primary_key=True, max_length=64)
    workspace: str = Field(sa_column=Column(Text(), nullable=False))
    artifact_id: str = Field(max_length=64, nullable=False)
    artifact_kind: str = Field(max_length=128, nullable=False)
    artifact_key: str = Field(sa_column=Column(Text(), nullable=False))
    version_before: int | None = Field(default=None)
    version_after: int = Field(nullable=False)
    writer_type: str = Field(max_length=16, nullable=False)
    writer_id: str = Field(sa_column=Column(Text(), nullable=False))
    run_id: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    group_id: str = Field(max_length=64, nullable=False)
    created_at: datetime = Field(default_factory=_utc_now, nullable=False)


class PaidAttemptRow(SQLModel, table=True):
    """Outcome of one paid call, shared by callers waiting on the same attempt."""

    __tablename__ = "translation_attempts"
    __table_args__ = (Index("ix_translation_attempts_started_at", "started_at"),)

    attempt_key: str = Field(primary_key=True, max_length=64)
    attempt_id: str = Field(max_length=36, nullable=False)
    failure: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    outcome: str | None = Field(default=None, sa_column=Column(Text(), nullable=True))
    started_at: datetime = Field(default_factory=_utc_now, nullable=False)


class PaidReplyRow(SQLModel, table=True):
    """One accepted reply fragment kept across retries of the same paid attempt."""

    __tablename__ = "paid_replies"
    __table_args__ = (Index("ix_paid_replies_created_at", "created_at"),)

    attempt_key: str = Field(primary_key=True, max_length=64)
    fingerprint: str = Field(primary_key=True, max_length=64)
    reply: str = Field(sa_column=Column(Text(), nullable=False))
    created_at: datetime = Field(default_factory=_utc_now, nullable=False)


class WorkspaceMigrationRow(SQLModel, table=True):
    """One completed one-time data migration per workspace."""

    __tablename__ = "workspace_migrations"

    workspace: str = Field(sa_column=Column(Text(), primary_key=True))
    name: str = Field(max_length=128, primary_key=True)
    migrated_at: datetime = Field(default_factory=_utc_now, nullable=False)
