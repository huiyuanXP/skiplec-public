"""Contracts of Vibe Study turns, stored answers and study trees.

The browser sanitizes model-generated SVG at render time. Storage bounds its size and shape.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, StringConstraints, TypeAdapter, ValidationError, field_validator, model_validator

from app.agent_sessions.store import Status
from app.chat.pi_agent.schemas import CurrentDocumentScope

MAX_SVG_CHARS = 24_000
MAX_STEPS = 7
# Older explanations stored before the seven-step limit may still carry up to twelve steps.
MAX_STORED_STEPS = 12
MAX_NODES = 200
MAX_DEPTH = 8
MAX_FOLLOW_UPS = 20
MAX_RETELL_ENTRIES = 10
NODE_ID = r"^[a-z0-9]{6,32}$"
NodeId = Annotated[str, Field(pattern=NODE_ID)]
AnchorSource = Literal["note", "explanation", "diagram", "question"]
AnchorText = Annotated[str, Field(min_length=1, max_length=2000)]
AnchorStart = Annotated[int, Field(strict=True, ge=0)]
Question = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]


class Diagram(BaseModel):
    title: str = Field(default="", max_length=200)
    alt: str = Field(default="", max_length=500)
    svg: str = Field(..., min_length=1, max_length=MAX_SVG_CHARS)

    @field_validator("svg")
    @classmethod
    def _is_svg(cls, value: str) -> str:
        if not value.lstrip().lower().startswith("<svg"):
            raise ValueError("The diagram must be one <svg> element")
        return value


class Step(BaseModel):
    say: str = Field(..., min_length=1, max_length=600)
    term: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class ExplanationStoredBody(BaseModel):
    """An explanation record that may already be on disk, including older 8-12 step records."""

    mode: Literal["draw", "steps"]
    summary: str = Field(..., min_length=1, max_length=2000)
    diagram: Diagram | None = None
    steps: list[Step] = Field(default_factory=list, max_length=MAX_STORED_STEPS)
    model: str = Field(..., min_length=1, max_length=128)
    output_truncated: bool = Field(default=False, exclude_if=lambda value: not value)

    @model_validator(mode="after")
    def _mode_fits_content(self) -> ExplanationStoredBody:
        if self.mode == "draw" and self.steps:
            raise ValueError("A single diagram has no steps")
        if self.mode == "steps":
            minimum_steps = 1 if self.output_truncated else 2
            if len(self.steps) < minimum_steps:
                raise ValueError(
                    "A truncated whiteboard needs at least one step"
                    if self.output_truncated
                    else "A whiteboard needs at least two steps"
                )
        return self


EXPLANATION_FIELDS = ("mode", "summary", "diagram", "steps", "model", "output_truncated")
NOTE_SHA256 = r"^[0-9a-f]{64}$"
GENERATION_ID = r"^[A-Za-z0-9-]{1,64}$"


def snapshot_explanation(document: dict[str, Any]) -> dict[str, Any] | None:
    """The storable fields of an explanation document, including its created_at, note digest and generation id."""
    created_at = document.get("created_at")
    if not isinstance(created_at, str) or not created_at:
        return None
    try:
        body = ExplanationStoredBody.model_validate(
            {
                key: document.get(key)
                for key in EXPLANATION_FIELDS
                if key != "output_truncated" or document.get(key) is not None
            }
        )
    except ValidationError:
        return None
    snapshot = body.model_dump()
    snapshot["created_at"] = created_at
    for key in ("note_sha256", "generation_id"):
        value = document.get(key)
        if isinstance(value, str) and value:
            snapshot[key] = value
    return snapshot


class ExplanationBody(ExplanationStoredBody):
    """A generated explanation ready to save."""

    steps: list[Step] = Field(default_factory=list, max_length=MAX_STEPS)
    # The note may change between generation and saving.
    note_sha256: str | None = Field(default=None, pattern=NOTE_SHA256)
    # A retry of the same generation keeps its original version.
    generation_id: str | None = Field(default=None, pattern=GENERATION_ID)


class ExplanationVersion(ExplanationStoredBody):
    created_at: str
    stale: bool | None


class ExplanationResponse(ExplanationStoredBody):
    created_at: str
    # True when the note changed after this explanation was written; None when its note digest is unknown.
    stale: bool | None
    # The explanation replaced by the last save, kept so the reader can switch back to it.
    previous: ExplanationVersion | None = None


class ExplanationDeletion(BaseModel):
    success: bool
    delete_id: str


class RetellComparisonItem(BaseModel):
    status: Literal["correct", "wrong", "missing"]
    said: str | None = Field(default=None, max_length=200)
    expected: str = Field(..., min_length=1, max_length=200)
    why: str | None = Field(default=None, max_length=400)
    link: str | None = Field(default=None, max_length=32)

    @model_validator(mode="after")
    def _fits_status(self) -> RetellComparisonItem:
        if self.status == "missing":
            if self.said:
                raise ValueError("A missing idea has no learner phrase")
        elif not (self.said and self.said.strip()):
            raise ValueError("A present idea needs the learner phrase")
        if self.status == "wrong" and self.said and self.said.strip() == self.expected.strip():
            raise ValueError("A wrong idea differs from the expected idea")
        return self


class RetellComparison(BaseModel):
    title: str = Field(..., min_length=1, max_length=120)
    items: list[RetellComparisonItem] = Field(..., min_length=1, max_length=8)


class RetellVerdict(BaseModel):
    correct: bool
    error_cause: Literal["structural_gap", "misunderstanding", "application_error", "metacognitive_error"] | None = None
    feedback: str = Field(..., min_length=1, max_length=20_000)
    comparison: RetellComparison | None = None

    @model_validator(mode="after")
    def _verdict_matches_comparison(self) -> RetellVerdict:
        if self.comparison is not None and self.correct != all(
            item.status == "correct" for item in self.comparison.items
        ):
            raise ValueError("The verdict disagrees with its comparison")
        if self.correct and self.error_cause is not None:
            raise ValueError("A correct retelling has no error cause")
        return self


RetellMode = Literal["retell", "self-test"]
Retelling = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class ExplanationTarget(BaseModel):
    kind: Literal["explanation"]
    # The `created_at` of the version the learner read.
    created_at: str = Field(..., min_length=1, max_length=64)


class NoteBranchTarget(BaseModel):
    kind: Literal["note_branch"]
    reply_id: NodeId


class PointBranchTarget(BaseModel):
    kind: Literal["point_branch"]
    point_id: str = Field(..., min_length=1, max_length=64)
    reply_id: NodeId


RetellTarget = Annotated[ExplanationTarget | NoteBranchTarget | PointBranchTarget, Field(discriminator="kind")]
RETELL_TARGET: TypeAdapter[RetellTarget] = TypeAdapter(RetellTarget)


class ExplainInput(BaseModel):
    kind: Literal["explain"]


class BranchAnchor(BaseModel):
    text: AnchorText
    source: AnchorSource | None = None
    start: AnchorStart | None = None
    turn_id: NodeId | None = None
    reference: str | None = Field(default=None, max_length=24_000)


class BranchInput(BaseModel):
    kind: Literal["branch"]
    point_id: str | None = Field(default=None, min_length=1, max_length=64)
    reply_id: NodeId
    parent_id: NodeId | None = None
    anchor: BranchAnchor
    question: Question | None = None


class FollowInput(BaseModel):
    kind: Literal["follow"]
    point_id: str | None = Field(default=None, min_length=1, max_length=64)
    reply_id: NodeId
    card_id: NodeId
    question: Question


class RetellInput(BaseModel):
    kind: Literal["retell"]
    mode: RetellMode
    target: RetellTarget
    retelling: Retelling
    language: Literal["zh", "en"]


StudyInput = Annotated[ExplainInput | BranchInput | FollowInput | RetellInput, Field(discriminator="kind")]


class StudyTurnRequest(BaseModel):
    turn_id: str = Field(pattern=r"^[A-Za-z0-9-]{8,64}$")
    scope: CurrentDocumentScope
    provider: str | None = Field(default=None, max_length=128)
    model: str = Field(..., min_length=1, max_length=128)
    thinking: str | None = Field(default=None, max_length=32)
    input: StudyInput


class StudyTurn(BaseModel):
    id: str
    task_id: str
    status: Status
    lost: bool
    scope: CurrentDocumentScope
    model: str
    provider: str | None = None
    thinking: str | None = None
    input: StudyInput
    error: str | None = None
    error_kind: str | None = None
    save_error: str | None = None
    output: dict[str, Any] | None = None


class StudyTurnList(BaseModel):
    turns: list[StudyTurn]


class RetellEntry(BaseModel):
    id: str = Field(..., min_length=1, max_length=64)
    created_at: str = Field(..., min_length=1, max_length=64)
    mode: RetellMode = "retell"
    retelling: Retelling
    stem: str = Field(default="", max_length=2000)
    reference: str = Field(default="", max_length=20_000)
    verdict: RetellVerdict


class RetellListResponse(BaseModel):
    task_id: str
    entries: list[RetellEntry]


RecordingKind = Literal["recorded", "already", "none", "failed"]


class RetellRecording(BaseModel):
    """What happened on the learner's knowledge points; `count` is the number of answers written."""

    kind: RecordingKind
    count: int = Field(default=0, ge=0)


class RetellResult(BaseModel):
    entry: RetellEntry
    recording: RetellRecording


class CardAnswer(BaseModel):
    id: NodeId
    answer: str = Field(..., max_length=20_000)
    diagram: Diagram | None = None
    model: str = Field(..., min_length=1, max_length=128)
    created_at: str = Field(..., min_length=1, max_length=64)
    output_truncated: bool = Field(default=False, exclude_if=lambda value: not value)


class FollowUp(CardAnswer):
    question: Question


class BranchNode(CardAnswer):
    parent_id: NodeId | None = None
    anchor_text: AnchorText
    anchor_source: AnchorSource | None = None
    # The browser counts UTF-16 units in the rendered text, which can differ from stored Markdown.
    anchor_start: AnchorStart | None = None
    anchor_turn_id: NodeId | None = None
    question: Question | None = None
    follow_ups: list[FollowUp] = Field(default_factory=list, max_length=MAX_FOLLOW_UPS)


class StoredTree(BaseModel):
    """The complete study tree, including branches retained in Trash."""

    note_scoped: bool
    version: int = Field(ge=0)
    nodes: list[BranchNode] = Field(max_length=MAX_NODES)

    @model_validator(mode="after")
    def _validate_branches(self) -> StoredTree:
        """Every card follows its parent. Only selections on the note can start additional roots."""
        depth: dict[str, int] = {}
        turns: dict[str, set[str]] = {}
        for index, node in enumerate(self.nodes):
            if node.id in depth:
                raise ValueError("Node ids must be unique")
            if node.anchor_source is not None and (node.parent_id is not None or not self.note_scoped):
                raise ValueError("An anchor source belongs to a note root")
            ids = {turn.id for turn in node.follow_ups}
            if len(ids) != len(node.follow_ups):
                raise ValueError("Follow-up ids must be unique within a card")
            turns[node.id] = ids
            if node.parent_id is None:
                if node.anchor_turn_id is not None:
                    raise ValueError("A follow-up anchor requires a parent card")
                if index and not self.note_scoped:
                    raise ValueError("The tree has one root, listed first")
                depth[node.id] = 1
                continue
            if node.parent_id not in depth:
                raise ValueError("A branch follows its parent")
            if node.anchor_turn_id is not None and node.anchor_turn_id not in turns[node.parent_id]:
                raise ValueError("The selected follow-up belongs to the parent card")
            depth[node.id] = depth[node.parent_id] + 1
            if depth[node.id] > MAX_DEPTH:
                raise ValueError(f"Branches nest at most {MAX_DEPTH} levels")
        return self


class TreeSnapshot(BaseModel):
    version: int
    nodes: list[BranchNode]
    hidden_count: int = Field(default=0, ge=0, exclude_if=lambda value: not value)


class TreeResponse(TreeSnapshot):
    point_id: str
    root_trashed: bool = Field(default=False, exclude_if=lambda value: not value)


class NoteTreeResponse(TreeSnapshot):
    task_id: str


class BranchDeletion(TreeSnapshot):
    trash_id: str
    root_trashed: bool = Field(default=False, exclude_if=lambda value: not value)
