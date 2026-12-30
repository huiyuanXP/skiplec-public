"""Shared contracts for chaptered note generation.

Every stage of the chaptered pipeline (source index, outline agent, chapter
writers, merge, render repair, benchmark harness) exchanges these models.
On-disk layout under ``{task_folder}/note_parts/`` (via UniversalFileHandler):

    source_index.json   SourceIndex
    outline.json        Outline
    ch_01.md            chapter markdown, starts with "## {title}"
    ch_01.meta.json     ChapterResult
    run.json            RunManifest
"""

from typing import Literal

from pydantic import BaseModel, Field

from app.llm.usage import Usage

SourceKind = Literal["slide", "frame"]
GenerationMode = Literal["single", "chaptered"]
StageName = Literal["parse", "outline", "chapters", "repair", "merge", "writer"]
ChapterStatus = Literal["done", "failed", "fallback"]


class TranscriptSegment(BaseModel):
    """One timed transcript span; seconds from the start of the recording."""

    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str


class SourceItem(BaseModel):
    """One slide page or one deduplicated video frame."""

    key: str  # slide: "{hash8}_{NNN}" (e.g. "d6bc70c6_012"); frame: "frame_{MM}_{SS}" (MM may be 3 digits)
    kind: SourceKind
    order: int  # global reading order across all PDFs, then frames by time
    t_sec: int | None = None  # frame time; slide time when aligned to the recording
    title: str = ""  # first markdown heading or first line, <= 80 chars
    preview: str = ""  # first 200 chars of the page analysis
    chars: int = 0  # length of the page analysis markdown


class SourceIndex(BaseModel):
    task_folder: str
    items: list[SourceItem]
    transcript: list[TranscriptSegment] = []
    duration_sec: float | None = None  # recording length; None for slides-only tasks


class GlossaryTerm(BaseModel):
    term: str
    definition: str
    first_chapter: int


class Chapter(BaseModel):
    """One outline entry; rendered as an H2 section of the final note."""

    id: int = Field(ge=1)  # 1..K, output order
    title: str  # becomes "## {title}"
    summary: str  # what this chapter covers, 1-2 sentences; also used for transitions
    slide_keys: list[str] = []  # primary pages, each non-skipped key belongs to exactly one chapter
    context_keys: list[str] = []  # read-only boundary pages from neighbouring chapters
    time_range: tuple[float, float] | None = None  # seconds; maps to frames and transcript lines
    max_chars: int = Field(gt=0)  # hard length limit for this chapter's markdown
    refers_to: list[int] = []  # chapters this one may cross-reference with [[ch:N]]


class SectionSkeleton(BaseModel):
    slide_keys: list[str] = []
    frame_keys: list[str] = []
    time_range: tuple[float, float] | None = None
    body: str = ""


class ChapterSkeleton(BaseModel):
    chapter_id: int = Field(ge=1)
    title: str
    time_range: tuple[float, float] | None
    max_chars: int = Field(gt=0)
    sections: list[SectionSkeleton]


class Outline(BaseModel):
    lecture_title: str  # becomes the single "# {lecture_title}" H1
    summary: str
    glossary: list[GlossaryTerm] = []
    chapters: list[Chapter]
    skipped_keys: list[str] = []  # title pages, "Questions?", blank pages


FallbackReason = Literal["invalid_reply", "no_usable_chapters"]
FallbackSplit = Literal["pages", "duration"]


class OutlineFallback(BaseModel):
    """Why the outline came from the deterministic splitter instead of the model."""

    reason: FallbackReason
    split_by: FallbackSplit


class Generation(BaseModel):
    id: str
    task_id: str | None
    language: str
    model: str
    resumed: bool = Field(default=False, exclude=True)


class ChapterResult(BaseModel):
    chapter_id: int
    status: ChapterStatus
    chars: int = 0
    attempts: int = 0
    rewrite_rounds: int = 0  # self-check rewrites after exceeding max_chars
    model: str
    degraded: bool = False  # produced by the fallback model
    input_sha256: str  # hash of the chapter input slice; unchanged hash + status done = reusable
    usage: Usage = Usage()
    latency_s: float = 0.0
    error: str | None = None
    reason: str | None = Field(default=None, exclude=True)


class StageTiming(BaseModel):
    name: StageName
    started_at: float  # unix seconds
    ended_at: float

    @property
    def seconds(self) -> float:
        return self.ended_at - self.started_at


class RenderStats(BaseModel):
    issues_before: int = 0
    issues_after: int = 0
    repaired_blocks: int = 0
    repair_rounds: int = 0
    fallback_blocks: int = 0  # blocks that ended in the deterministic fallback
    repaired_ids: list[str] = Field(default_factory=list, exclude_if=lambda ids: not ids)
    remaining_ids: list[str] = Field(default_factory=list, exclude_if=lambda ids: not ids)


class RunManifest(BaseModel):
    run_id: str
    generation: str | None = None
    mode: GenerationMode
    task_folder: str
    models: dict[str, str]  # role -> model id, e.g. {"outline": "claude-opus-5-5", "writer": ..., "repair": ...}
    effort: str | None = None  # e.g. "medium"
    language: str | None = None  # note language the writers used, e.g. "中文"
    concurrency: int = 1
    stages: list[StageTiming] = []
    chapters: list[ChapterResult] = []
    usage: Usage = Usage()
    render: RenderStats = RenderStats()
    git_sha: str | None = None
    warnings: list[str] = []  # e.g. frame dedup failures, transcript repairs
