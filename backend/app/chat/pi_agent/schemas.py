from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.kernel.operations import OperationInput

DEFAULT_MAX_CHARS = 12000
ContextSource = Literal["markdown", "document_json", "transcript", "image_analysis"]


class CurrentDocumentScope(OperationInput):
    kind: Literal["paper_reader", "html_note"]
    task_id: str = Field(..., min_length=1, max_length=200)
    file_name: str = Field(..., min_length=1, max_length=255)
    current_page: int | None = Field(default=None, ge=1, le=10000)
    current_hash: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{8,64}$")
    current_time: float | None = Field(default=None, ge=0, le=86400)

    @field_validator("task_id", "file_name")
    @classmethod
    def reject_paths(cls, value: str) -> str:
        value = value.strip()
        if not value or ".." in value or "/" in value or "\\" in value:
            raise ValueError("Resource identifiers cannot contain paths")
        return value

    @field_validator("file_name")
    @classmethod
    def require_note_file(cls, value: str) -> str:
        if not value.lower().endswith((".md", ".html")):
            raise ValueError("Current document must be a Markdown or HTML note")
        return value


class DocumentRequest(OperationInput):
    resource_scope: CurrentDocumentScope = Field(description="The document and current reading position.")


def _default_context_sources(data: dict[str, Any]) -> list[ContextSource]:
    # Validation can still be collecting errors for a missing or invalid scope.
    scope = data.get("resource_scope")
    if scope is not None and scope.kind == "paper_reader":
        return ["markdown", "document_json"]
    return ["markdown", "transcript", "image_analysis"]


class CurrentDocumentContextRequest(DocumentRequest):
    query: str = Field(
        default="",
        max_length=1000,
        description="Keywords or question used to rank relevant content from the current document.",
    )
    sources: list[ContextSource] = Field(
        default_factory=_default_context_sources,
        min_length=1,
        max_length=4,
        description="Document source types to inspect.",
    )
    # The Agent clips results at 20000 characters, so reserve room for the continuation hint.
    max_chars: int = Field(
        default=DEFAULT_MAX_CHARS, ge=1000, le=19500, description="Maximum number of characters returned."
    )
    offset: int = Field(
        default=0, ge=0, description="Character position to continue from, taken from the previous result."
    )


class CurrentDocumentContextItem(BaseModel):
    source: ContextSource
    label: str
    text: str
    page: int | None = None
    block_id: str | None = None


class CurrentDocumentContextResponse(BaseModel):
    content: str
    items: list[CurrentDocumentContextItem]
    truncated: bool = False
    next_offset: int | None = None
    note_sha256: str | None = Field(
        default=None,
        description=(
            "SHA-256 of the note file's raw text (whitespace and tags intact); set when the note body "
            "was read and null for papers."
        ),
    )


SourceScope = Annotated[
    Literal["current", "neighbors", "lecture"],
    Field(
        description=(
            "Where to look, following the reading position: current (the page or moment on screen; default), "
            "neighbors (one step either side), lecture (whole lecture, ranked by query)."
        )
    ),
]
SourceQuery = Annotated[
    str, Field(max_length=1000, description="Keywords used to rank results when searching the whole lecture.")
]
SourceMaxChars = Annotated[int, Field(ge=1000, le=20000, description="Maximum characters returned.")]
PageNumber = Annotated[int, Field(ge=1, le=10000)]
TIMESTAMP_PATTERN = r"^(\d{1,2}:)?\d{1,3}:\d{2}$"


class PageTextRequest(DocumentRequest):
    scope: SourceScope = "current"
    pages: list[PageNumber] | None = Field(
        default=None,
        min_length=1,
        max_length=20,
        description="Explicit page numbers (p.N of the PDF being read); overrides scope.",
    )
    query: SourceQuery = ""
    max_chars: SourceMaxChars = DEFAULT_MAX_CHARS


class PageImageRequest(DocumentRequest):
    scope: Literal["current", "neighbors"] = Field(
        default="current", description="current (default) or neighbors (previous, current and next page)."
    )
    pages: list[PageNumber] | None = Field(
        default=None,
        min_length=1,
        max_length=3,
        description="Explicit page numbers (p.N of the PDF being read, at most 3); overrides scope.",
    )


def timestamp_seconds(value: str) -> int:
    total = 0
    for part in value.split(":"):
        total = total * 60 + int(part)
    return total


class TimeSourceRequest(DocumentRequest):
    scope: SourceScope = "current"
    start: str | None = Field(
        default=None,
        pattern=TIMESTAMP_PATTERN,
        description="Start of an explicit time range, mm:ss or hh:mm:ss; overrides scope.",
    )
    end: str | None = Field(
        default=None,
        pattern=TIMESTAMP_PATTERN,
        description="End of an explicit time range, mm:ss or hh:mm:ss.",
    )
    query: SourceQuery = ""

    @model_validator(mode="after")
    def validate_time_range(self) -> "TimeSourceRequest":
        if self.start and self.end and timestamp_seconds(self.start) > timestamp_seconds(self.end):
            raise ValueError("The start time must be at or before the end time.")
        return self


class VideoFramesRequest(TimeSourceRequest):
    include_images: bool = Field(
        default=False, description="Also attach up to 3 frame images when the description is not enough."
    )


class TranscriptRequest(TimeSourceRequest):
    max_chars: SourceMaxChars = DEFAULT_MAX_CHARS


class SourceItem(BaseModel):
    label: str
    text: str
    page: int | None = None
    ref: str | None = None
    time: float | None = None


class SourceImage(BaseModel):
    label: str
    mime_type: str
    data: str
    page: int | None = None
    ref: str | None = None
    time: float | None = None


class SourceResponse(BaseModel):
    content: str
    items: list[SourceItem] = Field(default_factory=list)
    images: list[SourceImage] = Field(default_factory=list)
    truncated: bool = False


class PiProxyModel(BaseModel):
    """The browser-selected model and what the turn is for; credentials never come from the browser."""

    model_config = ConfigDict(extra="ignore")

    id: str = Field(..., min_length=1, max_length=300)
    provider: str = Field(..., min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")
    # Groups usage: the feature making the call and, for plugin features, the plugin id.
    # A closed set: the purpose also names the ledger row, and the ledger's own types stay server-side.
    purpose: Literal["chat", "vibe_study"] = "chat"
    plugin: Literal["", "vibe-study"] = ""
    # The user-selected thinking effort; empty keeps the server's per-endpoint default.
    effort: Literal["", "none", "minimal", "low", "medium", "high", "xhigh", "max"] = ""


class PiProxyTool(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(..., min_length=1, max_length=100, pattern=r"^[a-zA-Z0-9_-]+$")
    description: str = Field(default="", max_length=2000)
    parameters: dict[str, Any] = Field(default_factory=dict)


class PiProxyContext(BaseModel):
    model_config = ConfigDict(extra="ignore")

    system_prompt: str = Field(default="", alias="systemPrompt", max_length=50000)
    messages: list[dict[str, Any]] = Field(default_factory=list, max_length=100)
    tools: list[PiProxyTool] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def bound_serialized_context(self) -> "PiProxyContext":
        import json

        # Room for a few tool-result page images (base64 JPEG, ≤1568 px) next to the text context.
        if len(json.dumps(self.messages, ensure_ascii=False)) > 4_000_000:
            raise ValueError("Agent message context is too large")
        if len(json.dumps([tool.model_dump() for tool in self.tools], ensure_ascii=False)) > 50_000:
            raise ValueError("Agent tool definitions are too large")
        return self


class PiProxyOptions(BaseModel):
    model_config = ConfigDict(extra="ignore")

    temperature: float = Field(default=0.7, ge=0, le=2)
    max_tokens: int = Field(..., alias="maxTokens", ge=1, le=32768)
    reasoning: Literal["minimal", "low", "medium", "high", "xhigh"] | None = None


class PiProxyRequest(BaseModel):
    model: PiProxyModel
    context: PiProxyContext
    options: PiProxyOptions
