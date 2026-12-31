"""Conversation trees, Chat turn submission, history imports and feedback."""

import json
import math
from datetime import datetime, timezone
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response
from pydantic import UUID4, BaseModel, Field, StringConstraints, field_validator, model_validator

from app.agent_sessions import runtime, store
from app.agent_sessions.kinds import register_kind
from app.auth.dependencies import CurrentUser, get_current_user
from app.chat.branch_export import BranchExportError, render_branch_markdown
from app.chat.pi_agent.schemas import CurrentDocumentScope
from app.chat.schemas import (
    MAX_CHAT_ATTACHMENTS,
    MAX_CHAT_INSTRUCTION_LENGTH,
    ChatAttachment,
    ChatAttachmentRef,
    ChatSourceScope,
    UsedSource,
)
from app.chat.scope import ScopeAccessError, validate_source_scope
from app.chat.service import (
    MAX_CONVERSATIONS_PER_USER,
    ConversationIdConflictError,
    ConversationSummary,
    ImportOutsideHistoryError,
    MessageFeedbackTargetError,
    MessageIdConflictError,
    MessageParentError,
    NewMessage,
    conversation_service,
)
from app.chat.turns import ChatTurnKind
from app.core.db_models import MAX_CONVERSATION_NOTE_ID_LENGTH
from app.core.errors import capture_error
from app.gateway.capabilities import Capability
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_efforts import supported_efforts
from app.llm.model_source import agent_provider_id
from app.notes import trash
from app.notes.chat_identity import NoteIdFormat, migrate_chat_note_ids, resolve_chat_key
from app.notes.note_creation import create_markdown_note
from app.persistence import chat
from app.persistence.locking import named_lock
from app.shared.logger import get_logger

logger = get_logger(__name__)

router = APIRouter()
register_kind(ChatTurnKind())

MAX_MESSAGES_PER_REQUEST = 100
MAX_TEXT_LENGTH = 200_000
MAX_STEPS_BYTES = 128 * 1024
MESSAGE_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
ModelId = Annotated[str, Field(min_length=1, max_length=256)]


def _utc_iso(value: datetime) -> str:
    """Timestamps are stored as naive UTC; clients need the offset to place them in their own day."""
    aware = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    return aware.isoformat()


class MessageUsage(BaseModel):
    """Token usage of one assistant reply."""

    prompt_tokens: int = Field(ge=0)
    completion_tokens: int = Field(ge=0)
    cost: float | None = Field(default=None, ge=0)

    @field_validator("prompt_tokens", "completion_tokens", mode="before")
    @classmethod
    def _sanitize_token_count(cls, value: Any) -> Any:
        if value is None:
            return 0
        if isinstance(value, float) and not math.isfinite(value):
            return 0
        return value

    @field_validator("cost", mode="before")
    @classmethod
    def _sanitize_cost(cls, value: Any) -> float | None:
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return value


class MessageInput(BaseModel):
    """A finished chat message sent by the browser."""

    id: str = Field(pattern=MESSAGE_ID_PATTERN)
    role: Literal["user", "assistant"]
    content: str = Field(max_length=MAX_TEXT_LENGTH)
    parent_id: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)
    usage: MessageUsage | None = None
    quoted_text: str | None = Field(default=None, max_length=MAX_TEXT_LENGTH)
    model: str | None = Field(default=None, max_length=256)
    provider: str | None = Field(default=None, max_length=128)
    steps: list[dict[str, Any]] | None = Field(default=None, max_length=200)
    status: Literal["stopped", "failed"] | None = None
    error: str | None = Field(default=None, max_length=4000)
    error_kind: Literal["insufficient_tokens"] | None = None
    rewrite_of: str | None = Field(default=None, max_length=MAX_TEXT_LENGTH)
    attachments: list[ChatAttachment] | None = Field(default=None, max_length=MAX_CHAT_ATTACHMENTS)
    sources: list[UsedSource] | None = Field(default=None, max_length=200)
    truncated: bool | None = None
    output_truncated: bool | None = None
    created_at: datetime | None = None

    @field_validator("steps")
    @classmethod
    def _steps_fit(cls, steps: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
        if steps is not None and len(json.dumps(steps, ensure_ascii=False)) > MAX_STEPS_BYTES:
            raise ValueError("steps are too large")
        return steps

    def to_new_message(self, now: datetime) -> NewMessage:
        """The stored form; steps, status and error details live in the message's metadata."""
        metadata = {
            key: value
            for key, value in {
                "steps": self.steps,
                "status": self.status,
                "error": self.error,
                "error_kind": self.error_kind,
                "rewrite_of": self.rewrite_of,
                "usage": self.usage.model_dump(exclude_none=True) if self.usage else None,
                "attachments": [item.model_dump() for item in self.attachments] if self.attachments else None,
                "sources": [item.model_dump() for item in self.sources] if self.sources else None,
                "truncated": self.truncated,
                "output_truncated": self.output_truncated,
            }.items()
            if value is not None
        }
        created_at = self.created_at or now
        if created_at.tzinfo is not None:
            created_at = created_at.astimezone(timezone.utc).replace(tzinfo=None)
        return NewMessage(
            id=self.id,
            role=self.role,
            content=self.content,
            created_at=created_at,
            model=self.model,
            provider=self.provider,
            quoted_text=self.quoted_text,
            extra_metadata=metadata,
            parent_id=self.parent_id,
            parent_specified=self.parent_id is not None or "parent_id" in self.model_fields_set,
        )


class MessageItem(BaseModel):
    """Message item for conversation response."""

    id: str
    role: str
    content: str
    timestamp: str
    parent_id: str | None = None
    quoted_text: str | None = None
    model: str | None = None
    provider: str | None = None
    steps: list[dict[str, Any]] | None = None
    status: Literal["stopped", "failed"] | None = None
    error: str | None = None
    error_kind: Literal["insufficient_tokens"] | None = None
    rewrite_of: str | None = None
    usage: MessageUsage | None = None
    attachments: list[ChatAttachmentRef] | None = None
    sources: list[UsedSource] | None = None
    truncated: bool | None = None
    output_truncated: bool = Field(default=False, exclude_if=lambda value: not value)
    feedback_rating: Literal["up", "down"] | None = None
    feedback_reason: str | None = None


class ConversationExportResponse(BaseModel):
    """The current branch rendered as a Markdown file."""

    file_name: str
    content: str


class ExportNoteRequest(BaseModel):
    """The branch leaf to save; the newest leaf is used when omitted."""

    leaf_id: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)


class ExportedNoteResponse(BaseModel):
    """The note created from the current chat branch."""

    task_id: str
    file_name: str
    title: str


class TurnItem(BaseModel):
    id: str
    conversation_id: str
    status: store.Status
    parent_id: str
    model: str
    provider: str | None
    rewrite_of: str | None


def _turn_item(turn: store.Turn) -> TurnItem:
    assert turn.conversation_id
    return TurnItem(
        id=turn.id,
        conversation_id=turn.conversation_id,
        status=turn.status,
        parent_id=turn.request["parent_id"],
        model=turn.request["model"],
        provider=turn.request.get("provider"),
        rewrite_of=turn.request.get("rewrite_of"),
    )


class ConversationResponse(BaseModel):
    """Full conversation response with messages."""

    id: str
    title: str
    date: str
    updated_at: str
    note_id: str | None = None
    model: str | None = None
    provider: str | None = None
    thinking: str | None = None
    resource_scope: ChatSourceScope | None = None
    custom_instruction: str | None = None
    messages: list[MessageItem]
    active_turn: TurnItem | None = None


class ConversationListItem(BaseModel):
    """Conversation list item (without full message history)."""

    id: str
    title: str
    date: str
    updated_at: str
    note_id: str | None = None
    model: str | None = None
    provider: str | None = None
    thinking: str | None = None
    resource_scope: ChatSourceScope | None = None
    custom_instruction: str | None = None
    message_count: int


class ConversationFields(BaseModel):
    """Optional body for creating a conversation, with the messages of its first turn.

    A rebuild recreates a conversation from a local tree whose server copy is gone, so the conversation
    counts as current activity for the per-user cap while every message keeps the timestamp it was sent with.
    """

    title: Title = "New Chat"
    note_id: str | None = Field(default=None, min_length=1, max_length=MAX_CONVERSATION_NOTE_ID_LENGTH)
    note_id_format: NoteIdFormat | None = None
    model: ModelId | None = None
    provider: str | None = Field(default=None, max_length=128)
    thinking: str | None = Field(default=None, max_length=32)
    resource_scope: ChatSourceScope | None = None
    custom_instruction: str | None = Field(default=None, max_length=MAX_CHAT_INSTRUCTION_LENGTH)

    @field_validator("custom_instruction", mode="before")
    @classmethod
    def _strip_instruction(cls, value):
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("Custom instruction must be a string")
        cleaned = value.strip()
        if not cleaned:
            return None
        if len(cleaned) > MAX_CHAT_INSTRUCTION_LENGTH:
            raise ValueError("Custom instruction is too long")
        return cleaned


class CreateConversationRequest(ConversationFields):
    messages: list[MessageInput] = Field(default_factory=list, max_length=MAX_MESSAGES_PER_REQUEST)
    rebuild: bool = False
    # Multi-request browser imports choose the id before the first response can be lost.
    import_id: UUID4 | None = None
    import_last_message_at: datetime | None = None

    @model_validator(mode="after")
    def _import_activity(self) -> "CreateConversationRequest":
        if self.import_last_message_at is not None and (not self.import_id or self.rebuild or not self.messages):
            raise ValueError("Import activity requires an import id and the first batch of a browser history")
        return self


class TurnQuestion(BaseModel):
    id: str = Field(pattern=MESSAGE_ID_PATTERN)
    parent_id: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)
    content: str = Field(min_length=1, max_length=MAX_TEXT_LENGTH)
    quoted_text: str | None = Field(default=None, max_length=MAX_TEXT_LENGTH)
    attachments: list[ChatAttachmentRef] | None = Field(default=None, max_length=MAX_CHAT_ATTACHMENTS)


class StartTurnRequest(BaseModel):
    turn_id: str = Field(pattern=MESSAGE_ID_PATTERN)
    model: ModelId
    provider: str | None = Field(default=None, max_length=128)
    thinking: str | None = Field(default=None, max_length=32)
    user_message: TurnQuestion | None = None
    parent_id: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)
    replace_from: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)
    rewrite_of: str | None = Field(default=None, max_length=MAX_TEXT_LENGTH)
    document_scope: CurrentDocumentScope | None = None
    resource_scope: ChatSourceScope | None = None
    custom_instruction: str | None = Field(default=None, max_length=MAX_CHAT_INSTRUCTION_LENGTH)
    create: ConversationFields | None = None

    @model_validator(mode="after")
    def _valid_question(self) -> "StartTurnRequest":
        if (self.user_message is None) == (self.parent_id is None):
            raise ValueError("Provide exactly one of user_message or parent_id")
        if self.replace_from and not self.parent_id:
            raise ValueError("A retry requires parent_id")
        if self.document_scope and self.resource_scope:
            raise ValueError("Choose a document or selected sources")
        return self


class StartTurnResponse(BaseModel):
    turn: TurnItem
    conversation: ConversationListItem


class AppendMessagesRequest(BaseModel):
    """A finished turn to append to a conversation."""

    messages: list[MessageInput] = Field(min_length=1, max_length=MAX_MESSAGES_PER_REQUEST)
    title: Title | None = None
    # A model is stored together with its source and thinking effort.
    model: ModelId | None = None
    provider: str | None = Field(default=None, max_length=128)
    thinking: str | None = Field(default=None, max_length=32)
    # A retry replaces the failed turn: this message and every later one are dropped before appending.
    replace_from: str | None = Field(default=None, pattern=MESSAGE_ID_PATTERN)


class MessageFeedbackRequest(BaseModel):
    """A like or dislike on an assistant message, with an optional one-line reason. `rating: null` clears it."""

    rating: Literal["up", "down"] | None
    reason: str | None = Field(default=None, max_length=500)

    @field_validator("reason")
    @classmethod
    def _one_line(cls, reason: str | None) -> str | None:
        if reason is None:
            return None
        value = reason.strip()
        if "\n" in value or "\r" in value:
            raise ValueError("Feedback reason must be a single line")
        return value or None


class MessageFeedbackResponse(BaseModel):
    """The stored feedback of one assistant message."""

    message_id: str
    rating: Literal["up", "down"] | None = None
    reason: str | None = None


class UpdateConversationRequest(BaseModel):
    """Request body for changing a conversation's title, model, source scope or custom instruction."""

    title: Title | None = None
    model: ModelId | None = None
    provider: str | None = Field(default=None, max_length=128)
    thinking: str | None = Field(default=None, max_length=32)
    resource_scope: ChatSourceScope | None = None
    custom_instruction: str | None = Field(default=None, max_length=MAX_CHAT_INSTRUCTION_LENGTH)

    @field_validator("custom_instruction", mode="before")
    @classmethod
    def _strip_instruction(cls, value):
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("Custom instruction must be a string")
        cleaned = value.strip()
        if not cleaned:
            return None
        if len(cleaned) > MAX_CHAT_INSTRUCTION_LENGTH:
            raise ValueError("Custom instruction is too long")
        return cleaned

    @model_validator(mode="after")
    def _something_to_change(self) -> "UpdateConversationRequest":
        fields = self.model_fields_set
        changes_title_or_model = ("title" in fields and self.title is not None) or (
            "model" in fields and self.model is not None
        )
        if not changes_title_or_model and "resource_scope" not in fields and "custom_instruction" not in fields:
            raise ValueError("Provide a title, model, resource_scope or custom_instruction")
        if ("provider" in fields or "thinking" in fields) and not ("model" in fields and self.model is not None):
            raise ValueError("Changing the source or thinking effort requires a model")
        return self


def _message_item(message) -> MessageItem:
    metadata = message.extra_metadata or {}
    return MessageItem(
        id=message.id,
        role=message.role,
        content=message.content,
        timestamp=_utc_iso(message.created_at),
        parent_id=message.parent_id,
        quoted_text=message.quoted_text,
        model=message.model,
        provider=message.provider,
        steps=metadata.get("steps"),
        status=metadata.get("status"),
        error=metadata.get("error"),
        error_kind=metadata.get("error_kind"),
        rewrite_of=metadata.get("rewrite_of"),
        usage=metadata.get("usage"),
        attachments=metadata.get("attachments"),
        sources=metadata.get("sources"),
        truncated=metadata.get("truncated"),
        output_truncated=bool(metadata.get("output_truncated")),
        feedback_rating=message.feedback_rating,
        feedback_reason=message.feedback_reason,
    )


def _list_item(summary: ConversationSummary) -> ConversationListItem:
    conversation = summary.conversation
    return ConversationListItem(
        id=conversation.id,
        title=conversation.title,
        date=_utc_iso(conversation.created_at),
        updated_at=_utc_iso(conversation.updated_at),
        note_id=conversation.note_id,
        model=conversation.model,
        provider=conversation.provider,
        thinking=conversation.thinking,
        resource_scope=_scope_model(conversation.resource_scope),
        custom_instruction=conversation.custom_instruction,
        message_count=summary.message_count,
    )


def _scope_model(value: Any) -> ChatSourceScope | None:
    if value is None:
        return None
    try:
        return ChatSourceScope.model_validate(value)
    except Exception:
        return None


def _response(conversation, messages) -> ConversationResponse:
    return ConversationResponse(
        id=conversation.id,
        title=conversation.title,
        date=_utc_iso(conversation.created_at),
        updated_at=_utc_iso(conversation.updated_at),
        note_id=conversation.note_id,
        model=conversation.model,
        provider=conversation.provider,
        thinking=conversation.thinking,
        resource_scope=_scope_model(conversation.resource_scope),
        custom_instruction=conversation.custom_instruction,
        messages=[_message_item(message) for message in messages],
    )


def _new_messages(messages: list[MessageInput]) -> list[NewMessage]:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    return [message.to_new_message(now) for message in messages]


def _validate_conversation_scope(current_user: CurrentUser, scope: ChatSourceScope | None) -> None:
    if scope is None:
        return
    try:
        validate_source_scope(current_user, scope)
    except ScopeAccessError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None


def _validate_thinking(model: str | None, thinking: str | None) -> None:
    """Reject a thinking effort the model does not offer; an empty value means the model default."""
    if not thinking:
        return
    supported = supported_efforts(model or "")
    if thinking in supported:
        return
    detail = (
        f"Model '{model or ''}' supports these thinking efforts: {', '.join(supported)}"
        if supported
        else f"Model '{model or ''}' supports no thinking efforts"
    )
    raise HTTPException(status_code=422, detail=detail)


def _migrate_history(user: CurrentUser) -> None:
    try:
        migrate_chat_note_ids(user.username, user.clerk_user_id)
    except Exception as exc:
        logger.exception("Chat history migration failed")
        raise HTTPException(status_code=503, detail="Could not load chat history") from exc


def _document_key(user: CurrentUser, key: str | None, key_format: NoteIdFormat | None) -> str | None:
    if not key:
        return None
    try:
        return resolve_chat_key(user.username, user.clerk_user_id, key, key_format)
    except Exception as exc:
        logger.exception("Chat document lookup failed")
        raise HTTPException(status_code=503, detail="Could not resolve chat note ID") from exc


@router.get("/", response_model=list[ConversationListItem])
def list_conversations(
    note_id: Annotated[str | None, Query(min_length=1, max_length=MAX_CONVERSATION_NOTE_ID_LENGTH)] = None,
    note_id_format: NoteIdFormat | None = None,
    limit: Annotated[int, Query(ge=1, le=MAX_CONVERSATIONS_PER_USER)] = MAX_CONVERSATIONS_PER_USER,
    offset: Annotated[int, Query(ge=0)] = 0,
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    List the current user's conversations, most recently updated first.

    `note_id` keeps one note's conversations; `limit` and `offset` page through them. Message counts come
    from the same query as the list.
    """
    _migrate_history(current_user)
    key = _document_key(current_user, note_id, note_id_format)
    if note_id and not key:
        return []
    summaries = conversation_service.list_conversations(
        current_user.clerk_user_id, limit=limit, note_id=key, offset=offset
    )
    return [_list_item(summary) for summary in summaries]


@router.post("/", response_model=ConversationResponse)
def create_conversation(
    request: Annotated[CreateConversationRequest | None, Body()] = None,
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Create a conversation, optionally with the messages of its first turn.

    The user's least recently updated conversations beyond the cap are evicted.
    """
    request = request or CreateConversationRequest()
    _validate_conversation_scope(current_user, request.resource_scope)
    _validate_thinking(request.model, request.thinking)
    key = _document_key(current_user, request.note_id, request.note_id_format)
    if request.note_id and not key:
        raise HTTPException(status_code=409, detail="Ambiguous chat note ID")
    try:
        conversation = conversation_service.create_conversation(
            current_user.clerk_user_id,
            title=request.title,
            note_id=key,
            model=request.model,
            provider=request.provider,
            thinking=request.thinking,
            messages=_new_messages(request.messages),
            rebuild=request.rebuild,
            import_id=str(request.import_id) if request.import_id else None,
            import_last_message_at=request.import_last_message_at,
            resource_scope=request.resource_scope.model_dump() if request.resource_scope else None,
            custom_instruction=request.custom_instruction,
        )
    except ConversationIdConflictError:
        raise HTTPException(status_code=409, detail="Conversation id is already in use") from None
    except ImportOutsideHistoryError:
        raise HTTPException(status_code=409, detail="Imported history falls outside the conversation limit") from None
    except MessageIdConflictError:
        raise HTTPException(status_code=409, detail="Message id is already in use") from None
    except MessageParentError:
        raise HTTPException(status_code=422, detail="Message parent is not in this conversation") from None
    messages = conversation_service.get_messages(conversation.id, current_user.clerk_user_id)
    return _response(conversation, messages)


@router.get("/{conversation_id}", response_model=ConversationResponse)
def get_conversation(conversation_id: str, current_user: CurrentUser = Depends(get_current_user)):
    """
    Get a conversation with its complete message tree.

    Returns the conversation metadata and every message, oldest first.
    """
    _migrate_history(current_user)
    clerk_user_id = current_user.clerk_user_id
    conversation = conversation_service.get_conversation(conversation_id, clerk_user_id)
    if not conversation:
        raise HTTPException(status_code=404, detail="Conversation not found")

    active = store.active_turn(_session_id(conversation_id), clerk_user_id)
    result = _response(conversation, conversation_service.get_messages(conversation_id, clerk_user_id))
    result.active_turn = _turn_item(active) if active else None
    return result


@router.post("/{conversation_id}/messages", response_model=ConversationListItem)
def append_messages(
    conversation_id: str,
    request: AppendMessagesRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Append a finished turn (completed, stopped or failed) to a conversation.

    Replaying a stored message id is a no-op. `replace_from` drops that message and the ones after it first,
    which is how a retry replaces the failed turn.
    """
    _validate_thinking(request.model, request.thinking)
    try:
        summary = conversation_service.append_messages(
            conversation_id,
            current_user.clerk_user_id,
            _new_messages(request.messages),
            title=request.title,
            model=request.model,
            provider=request.provider,
            thinking=request.thinking,
            replace_from=request.replace_from,
        )
    except MessageIdConflictError:
        raise HTTPException(status_code=409, detail="Message id is already in use") from None
    except MessageParentError:
        raise HTTPException(status_code=422, detail="Message parent is not in this conversation") from None
    if summary is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return _list_item(summary)


def _conversation_branch_export(conversation_id: str, clerk_user_id: str, leaf_id: str | None):
    conversation = conversation_service.get_conversation(conversation_id, clerk_user_id)
    if not conversation:
        raise HTTPException(status_code=404, detail="Conversation not found")
    messages = conversation_service.get_branch_messages(conversation_id, clerk_user_id, leaf_id)
    try:
        return render_branch_markdown(conversation, messages, leaf_id)
    except BranchExportError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None


@router.get("/{conversation_id}/export", response_model=ConversationExportResponse)
def export_conversation(
    conversation_id: str,
    leaf_id: Annotated[str | None, Query(min_length=1, max_length=64, pattern=MESSAGE_ID_PATTERN)] = None,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Export only the branch ending at `leaf_id` as a Markdown file; sibling branches stay out."""
    export = _conversation_branch_export(conversation_id, current_user.clerk_user_id, leaf_id)
    return ConversationExportResponse(file_name=export.file_name, content=export.content)


@router.post("/{conversation_id}/export/note", response_model=ExportedNoteResponse, status_code=201)
def save_conversation_as_note(
    conversation_id: str,
    request: Annotated[ExportNoteRequest | None, Body()] = None,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Save the current branch as a new Markdown note in the caller's notes."""
    export = _conversation_branch_export(
        conversation_id,
        current_user.clerk_user_id,
        request.leaf_id if request else None,
    )
    try:
        created = create_markdown_note(
            username=current_user.username,
            clerk_user_id=current_user.clerk_user_id,
            title=export.title,
            content=export.content,
            source_conversation_id=conversation_id,
        )
    except Exception as exc:
        capture_error(exc, context="chat-export-note")
        logger.error("Failed to save conversation %s as a note: %s", conversation_id, exc)
        raise HTTPException(status_code=500, detail="Failed to save note") from exc
    return ExportedNoteResponse(task_id=created.task_id, file_name=created.file_name, title=created.title)


@router.delete("/{conversation_id}")
def delete_conversation(conversation_id: str, current_user: CurrentUser = Depends(get_current_user)):
    """
    Move a conversation and its messages to the trash.

    It stays restorable for the retention window through `/api/html_notes/trash/`, then it is deleted
    for good.
    """
    if not trash.trash_container(current_user.clerk_user_id, "conversation", conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    active = store.active_turn(_session_id(conversation_id), current_user.clerk_user_id)
    if active:
        runtime.stop_turn(active.id, current_user.clerk_user_id)
    return {
        "success": True,
        "message": "Conversation moved to Trash",
        "restorable": True,
        "conversation_id": conversation_id,
    }


@router.patch("/{conversation_id}")
def update_conversation(
    conversation_id: str,
    request: UpdateConversationRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """
    Rename a conversation, change its selected model, source scope or custom instruction.

    Returns the updated conversation.
    """
    clerk_user_id = current_user.clerk_user_id
    existing = conversation_service.get_conversation(conversation_id, clerk_user_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Conversation not found")
    changes: dict[str, Any] = {}
    if "title" in request.model_fields_set and request.title is not None:
        changes["title"] = request.title
    if "model" in request.model_fields_set and request.model is not None:
        _validate_thinking(request.model, request.thinking)
        changes["model"] = request.model
        changes["provider"] = request.provider or ""
        changes["thinking"] = request.thinking or ""
    if "resource_scope" in request.model_fields_set:
        _validate_conversation_scope(current_user, request.resource_scope)
        changes["resource_scope"] = request.resource_scope.model_dump() if request.resource_scope else None
    if "custom_instruction" in request.model_fields_set:
        changes["custom_instruction"] = request.custom_instruction
    conversation = conversation_service.update_conversation(conversation_id, clerk_user_id, **changes)
    if not conversation:
        raise HTTPException(status_code=404, detail="Conversation not found")

    return {
        "success": True,
        "id": conversation.id,
        "title": conversation.title,
        "model": conversation.model,
        "provider": conversation.provider,
        "thinking": conversation.thinking,
        "resource_scope": conversation.resource_scope,
        "custom_instruction": conversation.custom_instruction,
    }


def _save_feedback(conversation_id: str, message_id: str, clerk_user_id: str, *, rating, reason):
    try:
        message = conversation_service.set_message_feedback(
            conversation_id, message_id, clerk_user_id, rating=rating, reason=reason
        )
    except MessageFeedbackTargetError:
        raise HTTPException(status_code=422, detail="Feedback is only stored on assistant messages") from None
    if message is None:
        raise HTTPException(status_code=404, detail="Message not found")
    return MessageFeedbackResponse(
        message_id=message.id,
        rating=message.feedback_rating,
        reason=message.feedback_reason,
    )


@router.put("/{conversation_id}/messages/{message_id}/feedback", response_model=MessageFeedbackResponse)
def set_message_feedback(
    conversation_id: str,
    message_id: str,
    request: MessageFeedbackRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Store a like or dislike on one of the caller's assistant messages, with an optional one-line reason."""
    return _save_feedback(
        conversation_id,
        message_id,
        current_user.clerk_user_id,
        rating=request.rating,
        reason=request.reason,
    )


@router.delete("/{conversation_id}/messages/{message_id}/feedback", response_model=MessageFeedbackResponse)
def clear_message_feedback(
    conversation_id: str,
    message_id: str,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Remove the caller's feedback from one of their assistant messages."""
    return _save_feedback(conversation_id, message_id, current_user.clerk_user_id, rating=None, reason=None)


def _session_id(conversation_id: str) -> str:
    return f"chat:{conversation_id}"


def _start_turn(
    tx: Any, cid: str, request: StartTurnRequest, user: CurrentUser
) -> tuple[store.Turn, bool, ConversationSummary]:
    uid = user.clerk_user_id
    summary = chat.turn_conversation(tx, cid, uid)
    if summary is None:
        create = request.create
        if create is None:
            raise HTTPException(404, "Conversation not found")
        key = _document_key(user, create.note_id, create.note_id_format)
        if create.note_id and not key:
            raise HTTPException(409, "Ambiguous chat note ID")
        summary = chat.create_turn_conversation(
            tx,
            cid,
            uid,
            title=create.title,
            note_id=key,
            model=request.model,
            provider=request.provider,
            thinking=request.thinking,
            resource_scope=create.resource_scope.model_dump() if create.resource_scope else None,
            custom_instruction=create.custom_instruction,
            keep=MAX_CONVERSATIONS_PER_USER,
        )
    question = request.user_message
    parent_id = question.id if question else request.parent_id
    assert parent_id
    payload = request.model_dump(exclude={"create", "user_message", "turn_id", "replace_from"})
    payload["parent_id"] = parent_id
    payload["conversation_instruction"] = summary.conversation.custom_instruction
    if not request.document_scope and not request.resource_scope:
        payload["resource_scope"] = summary.conversation.resource_scope
    if question and not summary.message_count:
        payload["first_question"] = question.content

    turn, created = store.start(
        turn_id=request.turn_id,
        session_id=_session_id(cid),
        conversation_id=cid,
        clerk_user_id=uid,
        kind=ChatTurnKind.name,
        provider="pi",
        request=payload,
        owner=runtime.owner_id(),
    )
    if turn.conversation_id != cid or turn.kind != ChatTurnKind.name:
        raise ConversationIdConflictError()
    if created:
        message = (
            NewMessage(
                id=question.id,
                role="user",
                content=question.content,
                parent_id=question.parent_id,
                parent_specified=True,
                quoted_text=question.quoted_text,
                extra_metadata={"attachments": [item.model_dump(exclude_none=True) for item in question.attachments]}
                if question.attachments
                else None,
                created_at=datetime.now(timezone.utc).replace(tzinfo=None),
            )
            if question
            else None
        )
        chat.write_turn_question(
            tx,
            cid,
            uid,
            turn_id=turn.id,
            model=request.model,
            provider=request.provider,
            thinking=request.thinking,
            parent_id=parent_id,
            question=message,
            replace_from=request.replace_from,
        )
        summary = chat.turn_conversation(tx, cid, uid)
        if summary is None:
            raise HTTPException(404, "Conversation not found")
    return turn, created, summary


@router.post("/{conversation_id}/turns", status_code=201)
def start_turn(
    conversation_id: UUID,
    request: StartTurnRequest,
    response: Response,
    current_user: CurrentUser = Depends(get_current_user),
) -> StartTurnResponse:
    if runtime.draining():
        raise HTTPException(503, "Server is shutting down")
    _validate_thinking(request.model, request.thinking)
    if agent_provider_id(request.provider) is not None:
        resolve_endpoint_for_dispatch(
            current_user.clerk_user_id,
            request.provider,
            request.model,
            needs=Capability.TOOLS,
        )
    try:
        # The account lock serializes cap eviction and joins store.start to the conversation transaction.
        with named_lock(f"chat:start:{current_user.clerk_user_id}"), store.transaction() as tx:
            turn, created, summary = _start_turn(tx, str(conversation_id), request, current_user)
    except store.SessionBusyError as exc:
        raise HTTPException(409, {"code": "TURN_ACTIVE", "turn": _turn_item(exc.turn).model_dump()}) from None
    except (ConversationIdConflictError, MessageIdConflictError, PermissionError):
        raise HTTPException(409, "Conversation or message id is already in use") from None
    except MessageParentError:
        raise HTTPException(422, "Invalid message parent or reply") from None
    except chat.ReplyReplacedError:
        raise HTTPException(409, {"code": "REPLY_NOT_REPLACEABLE"}) from None
    if turn.status == "queued":
        # A resend also covers a first request that committed the turn and lost its answer before dispatch.
        runtime.dispatch_turn(turn)
    if not created:
        response.status_code = 200
    return StartTurnResponse(turn=_turn_item(turn), conversation=_list_item(summary))
