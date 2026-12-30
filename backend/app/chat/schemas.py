import re
from datetime import datetime
from enum import Enum
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

MAX_SCOPE_NOTES = 50
MAX_SCOPE_COURSES = 10
MAX_CHAT_ATTACHMENTS = 10
MAX_CHAT_INSTRUCTION_LENGTH = 4000

_NOTE_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_COURSE_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_ATTACHMENT_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"


class MessageRole(str, Enum):
    USER = "user"
    ASSISTANT = "assistant"


class Message(BaseModel):
    id: str
    content: str
    role: MessageRole
    timestamp: datetime


class Conversation(BaseModel):
    id: str
    title: str
    date: datetime
    messages: list[Message]


class ChatSourceScope(BaseModel):
    """The notes and courses a chat turn uses as selected source context."""

    note_ids: list[str] = Field(default_factory=list, max_length=MAX_SCOPE_NOTES)
    course_ids: list[str] = Field(default_factory=list, max_length=MAX_SCOPE_COURSES)

    @field_validator("note_ids", "course_ids", mode="before")
    @classmethod
    def _clean_ids(cls, value):
        if value is None:
            return []
        if not isinstance(value, list):
            raise ValueError("Scope ids must be a list")
        cleaned: list[str] = []
        for item in value:
            if not isinstance(item, str):
                raise ValueError("Scope ids must be strings")
            candidate = item.strip()
            if not candidate:
                raise ValueError("Scope ids must not be empty")
            if candidate not in cleaned:
                cleaned.append(candidate)
        return cleaned

    @field_validator("note_ids")
    @classmethod
    def _validate_note_ids(cls, ids: list[str]) -> list[str]:
        for note_id in ids:
            if ".." in note_id or not _NOTE_ID_PATTERN.fullmatch(note_id):
                raise ValueError("Invalid note id")
        return ids

    @field_validator("course_ids")
    @classmethod
    def _validate_course_ids(cls, ids: list[str]) -> list[str]:
        for course_id in ids:
            if ".." in course_id or not _COURSE_ID_PATTERN.fullmatch(course_id):
                raise ValueError("Invalid course id")
        return ids

    @model_validator(mode="after")
    def _require_at_least_one(self) -> "ChatSourceScope":
        if not self.note_ids and not self.course_ids:
            raise ValueError("Provide at least one note or course")
        return self


ChatAttachmentKind = Literal["image", "text", "pdf"]


class ChatAttachmentRef(BaseModel):
    """A reference to an uploaded chat attachment; stored metadata is authoritative."""

    id: str = Field(pattern=_ATTACHMENT_ID_PATTERN)
    name: str | None = Field(default=None, max_length=255)
    mime_type: str | None = Field(default=None, max_length=100)
    kind: ChatAttachmentKind | None = None
    size: int | None = Field(default=None, ge=0)


class ChatAttachment(BaseModel):
    id: str = Field(pattern=_ATTACHMENT_ID_PATTERN)
    name: str = Field(max_length=255)
    mime_type: str = Field(max_length=100)
    kind: ChatAttachmentKind
    size: int = Field(ge=0)


class UsedSource(BaseModel):
    kind: Literal["note", "course", "attachment"]
    id: str
    label: str
    task_id: str | None = None
    course_id: str | None = None
    chunks: int = 0
    truncated: bool = False


class Model(BaseModel):
    id: str
    name: str
    description: str | None = None
