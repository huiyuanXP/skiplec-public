"""Wire contract of the Lens workspace: the notes, highlights, board and handoff card of one paper.

Field names follow the browser's `PaperReaderLensWorkspace` type, so the document travels unchanged.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_TEXT_CHARS = 20_000
MAX_HTML_CHARS = 100_000
MAX_ID_CHARS = 200
MAX_NOTES = 2000
MAX_ANNOTATIONS = 3000
MAX_BOARD_ITEMS = 1000
MAX_ANCHOR_TEXT_CHARS = 48

HighlightColor = Literal["yellow", "green", "blue", "pink", "purple"]


class _Wire(BaseModel):
    model_config = ConfigDict(populate_by_name=True)


class SelectionPoint(_Wire):
    """One end of a highlight, as a position in the paper's own text.

    `block_id` names a block of the parsed layout, or a translation entry when `part` is
    `translation`. `offset` counts UTF-16 units in that block's source text. `text` is the source
    text next to the point; when it no longer matches, the paper was parsed or translated again and
    the position is lost.
    """

    block_id: str = Field(..., min_length=1, max_length=MAX_ID_CHARS, alias="blockId")
    part: Literal["source", "translation"]
    offset: int = Field(..., ge=0)
    text: str = Field(..., max_length=MAX_ANCHOR_TEXT_CHARS)


class SelectionAnchor(_Wire):
    start: SelectionPoint
    end: SelectionPoint


class LensAnnotation(_Wire):
    id: str = Field(..., min_length=1, max_length=MAX_ID_CHARS)
    # None marks a lost position; the quote and the note stay readable.
    anchor: SelectionAnchor | None
    block_ids: list[str] = Field(default_factory=list, max_length=200, alias="blockIds")
    selected_text: str = Field(..., max_length=MAX_TEXT_CHARS, alias="selectedText")
    selected_html: str = Field(..., max_length=MAX_HTML_CHARS, alias="selectedHtml")
    note_text: str = Field(default="", max_length=MAX_TEXT_CHARS, alias="noteText")
    color: HighlightColor | None = None
    created_at: float = Field(..., alias="createdAt")


class LensLocateAnnotation(_Wire):
    """A browser annotation whose anchor is the raw value saved before the block format."""

    id: str = Field(..., min_length=1, max_length=MAX_ID_CHARS)
    anchor: Any = None
    block_ids: list[str] = Field(default_factory=list, max_length=200, alias="blockIds")
    selected_text: str = Field(..., max_length=MAX_TEXT_CHARS, alias="selectedText")
    selected_html: str = Field(..., max_length=MAX_HTML_CHARS, alias="selectedHtml")
    note_text: str = Field(default="", max_length=MAX_TEXT_CHARS, alias="noteText")
    color: HighlightColor | None = None
    created_at: float = Field(..., alias="createdAt")


class LensLocateRequest(_Wire):
    annotations: list[LensLocateAnnotation] = Field(..., max_length=MAX_ANNOTATIONS)


class LensLocateResponse(_Wire):
    annotations: list[LensAnnotation]


class LensBoardItem(_Wire):
    id: str = Field(..., min_length=1, max_length=MAX_ID_CHARS)
    block_id: str = Field(..., min_length=1, max_length=MAX_ID_CHARS, alias="blockId")
    kind: Literal["text", "figure", "table", "note"]
    title: str = Field(..., min_length=1, max_length=500)
    text: str = Field(default="", max_length=MAX_TEXT_CHARS)
    page_index: int = Field(..., ge=0, alias="pageIndex")
    created_at: float = Field(..., alias="createdAt")


class HandoffCard(_Wire):
    tags: list[str] = Field(default_factory=list, max_length=12)
    remarks: str = Field(default="", max_length=MAX_TEXT_CHARS)

    @field_validator("tags")
    @classmethod
    def _short_tags(cls, value: list[str]) -> list[str]:
        if any(len(tag) > 100 for tag in value):
            raise ValueError("A tag may hold at most 100 characters")
        return value


class LensWorkspace(_Wire):
    notes: dict[str, str] = Field(default_factory=dict)
    annotations: list[LensAnnotation] = Field(default_factory=list, max_length=MAX_ANNOTATIONS)
    board: list[LensBoardItem] = Field(default_factory=list, max_length=MAX_BOARD_ITEMS)
    handoff: HandoffCard = Field(default_factory=HandoffCard)

    @field_validator("notes")
    @classmethod
    def _bounded_notes(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > MAX_NOTES:
            raise ValueError(f"A paper holds at most {MAX_NOTES} block notes")
        for block_id, text in value.items():
            if not block_id or len(block_id) > MAX_ID_CHARS or len(text) > MAX_TEXT_CHARS:
                raise ValueError("A block note is too long or has no block id")
        return value


UndoGroupId = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9-]+$")]


class LensWorkspaceSave(_Wire):
    """The browser's save: the whole workspace, the version it was loaded or last saved at,
    and the upload marker of the paper it belongs to."""

    base_version: int = Field(..., ge=0)
    paper_created_at: str
    workspace: LensWorkspace
    undo_group_id: UndoGroupId | None = None


class LensWorkspaceUndo(_Wire):
    undo_group_id: UndoGroupId
    paper_created_at: str


class LensWorkspaceResponse(_Wire):
    task_id: str
    version: int
    paper_created_at: str
    workspace: LensWorkspace


class LensWorkspaceUndoResponse(LensWorkspaceResponse):
    undone: bool


class PaperAnnotations(_Wire):
    task_id: str
    file_name: str
    title: str
    annotations: list[LensAnnotation]
    notes: dict[str, str]


class AnnotationsOverview(_Wire):
    papers: list[PaperAnnotations]
