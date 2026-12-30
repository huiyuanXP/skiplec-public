from typing import Literal

from pydantic import BaseModel, Field, field_validator


class PaperReaderDocumentItem(BaseModel):
    task_id: str
    file_name: str
    mtime: float
    size: int
    display_name: str
    created_at: str = ""
    note_type: Literal["markdown"] = "markdown"
    folder_id: str | None = None
    placement_version: int = 0
    course_id: str | None = None
    sort_order: int = 0
    shared_source_task_id: str | None = None
    storage_prefix: str | None = None
    pdf_file_name: str | None = None
    json_file_name: str | None = None
    parse_status: Literal["parsing", "completed", "failed"] = "completed"
    parse_error: str | None = None
    parse_task_id: str | None = None


class PaperReaderUploadResponse(PaperReaderDocumentItem):
    document_id: str
    markdown_file_name: str = "note.md"
    status: Literal["pending", "completed"] = "completed"


class PaperReaderParseRetryResponse(BaseModel):
    task_id: str
    status: str = "pending"


class PaperReaderRenameRequest(BaseModel):
    new_title: str = Field(..., min_length=1, max_length=500)

    @field_validator("new_title")
    @classmethod
    def _strip_title(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Title must not be empty")
        return value
