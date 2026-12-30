"""Deterministic note steps over current source, outline and chapter artifacts."""

from functools import partial

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.kernel.artifacts import Artifact, get_artifact_store, input_lineage_of, workspace_for_task_folder
from app.kernel.pending_outputs import settle_outputs
from app.kernel.projection_locks import workspace_projection_lock
from app.note_generation.chaptered.models import ChapterSkeleton, Outline, SourceIndex
from app.note_generation.chaptered.outline import chapter_skeleton, outline_skeleton
from app.note_generation.chaptered.pipeline import merge_note
from app.note_generation.step_inputs import (
    load_chapter_heads,
    load_note_sources,
    load_outline_head,
    resolve_note_folder,
)
from app.notes.source_materials_state import pdf_hash_aliases


class NoteStep(ops.OperationInput):
    task_id: str


class ChapterStep(NoteStep):
    chapter_id: int = Field(ge=1)


class StepArtifact(BaseModel):
    kind: str
    key: str
    version: int
    workspace: str


class SourceIndexResult(BaseModel):
    artifact: StepArtifact
    index: SourceIndex


class OutlineSkeletonResult(BaseModel):
    artifact: StepArtifact
    outline: Outline


class ChapterSkeletonResult(BaseModel):
    artifact: StepArtifact
    chapter: ChapterSkeleton


class MergeResult(BaseModel):
    artifact: StepArtifact
    markdown: str
    stale_chapters: list[int]
    report: dict[str, int]


def _resolve(request: NoteStep, caller: ops.OperationCaller) -> str:
    return resolve_note_folder(caller.user, request.task_id)


_note_step = partial(
    ops.operation, scope="notes:write", side_effect="write", idempotent=True, undo="none", mode="sync", resolve=_resolve
)


def _save(folder: str, operation: str, kind: str, key: str, content: BaseModel | str, lineage: dict) -> StepArtifact:
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()
    payload = content if isinstance(content, str) else content.model_dump(mode="json")
    with workspace_projection_lock(kind, workspace):
        head = store.head(workspace, kind, key)
        if head and head.input_lineage == lineage:
            current = store.read_text(head) if isinstance(payload, str) else store.read_json(head, migrate=False)
            if current == payload:
                return StepArtifact.model_validate(head, from_attributes=True)
        producer = f"operation:{operation}"
        if isinstance(payload, str):
            saved = store.put_text(
                workspace, kind, key, payload, media_type="text/markdown", producer=producer, input_lineage=lineage
            )
        else:
            saved = store.put_json(workspace, kind, key, payload, producer=producer, input_lineage=lineage)
        return StepArtifact.model_validate(saved, from_attributes=True)


@_note_step(
    "note.build_source_index",
    input=NoteStep,
    output=SourceIndexResult,
    description=(
        "Index parsed slides, recording frames and transcripts for a note's task_id. "
        "Inspect the source keys before calling note.outline_skeleton or note.plan_outline."
    ),
)
def build_source_index(request: NoteStep, call: ops.OperationCall) -> SourceIndexResult:
    sources = load_note_sources(call.target)
    settle_outputs(call.target, "note.source_index")
    index = sources.index(call.target)
    artifact = _save(
        call.target, "note.build_source_index", "note.source_index", "source_index", index, sources.lineage
    )
    return SourceIndexResult(artifact=artifact, index=index.model_copy(update={"task_folder": request.task_id}))


@_note_step(
    "note.outline_skeleton",
    input=NoteStep,
    output=OutlineSkeletonResult,
    description=(
        "Split a note's parsed sources into chapters by page and time. "
        "Fill in the lecture and chapter titles, summaries, glossary and references."
    ),
)
def build_outline_skeleton(request: NoteStep, call: ops.OperationCall) -> OutlineSkeletonResult:
    sources = load_note_sources(call.target)
    outline = outline_skeleton(sources.index(call.target))
    artifact = _save(call.target, "note.outline_skeleton", "note.outline.skeleton", "outline", outline, sources.lineage)
    return OutlineSkeletonResult(artifact=artifact, outline=outline)


@_note_step(
    "note.chapter_skeleton",
    input=ChapterStep,
    output=ChapterSkeletonResult,
    description=(
        "Use a chapter_id from the current note.outline and the note's parsed sources to group pages and frames "
        "into timed sections. Fill each section's body with chapter prose."
    ),
)
def build_chapter_skeleton(request: ChapterStep, call: ops.OperationCall) -> ChapterSkeletonResult:
    outline, head = load_outline_head(call.target)
    chapter = next((c for c in outline.chapters if c.id == request.chapter_id), None)
    if chapter is None:
        raise ops.not_found(f"Chapter {request.chapter_id} not found")
    sources = load_note_sources(call.target)
    skeleton = chapter_skeleton(chapter, sources.index(call.target))
    artifact = _save(
        call.target,
        "note.chapter_skeleton",
        "note.chapter.skeleton",
        f"ch_{chapter.id:02d}",
        skeleton,
        input_lineage_of(head, *sources.artifacts),
    )
    return ChapterSkeletonResult(artifact=artifact, chapter=skeleton)


def _uses_outline(chapter: Artifact, outline: Artifact) -> bool:
    lineage = chapter.input_lineage
    inputs = lineage.get("inputs") if isinstance(lineage, dict) else lineage
    return isinstance(inputs, list) and any(
        isinstance(ref, dict)
        and ref.get("kind") == outline.kind
        and ref.get("key") == outline.key
        and ref.get("version") == outline.version
        for ref in inputs
    )


@_note_step(
    "note.merge",
    input=NoteStep,
    output=MergeResult,
    description=(
        "Merge the current outline and chapter artifacts into a Markdown candidate. Review stale_chapters, "
        "then pass the artifact's kind, key and version to note.propose_edit and note.apply_edit as artifact."
    ),
)
def merge(request: NoteStep, call: ops.OperationCall) -> MergeResult:
    outline, head = load_outline_head(call.target)
    chapters = load_chapter_heads(call.target)
    ids = [c.id for c in outline.chapters]
    missing = [str(i) for i in ids if i not in chapters or not chapters[i][0].strip()]
    if missing:
        raise ops.conflict(f"Missing chapter bodies: {', '.join(missing)}")
    report: dict[str, int] = {}
    markdown = merge_note(
        outline, {i: chapters[i][0] for i in ids}, call.target, report=report, aliases=pdf_hash_aliases(call.target)
    )
    artifact = _save(
        call.target,
        "note.merge",
        "note.merged",
        "note",
        markdown,
        input_lineage_of(head, *(chapters[i][1] for i in ids)),
    )
    stale = [i for i in ids if not _uses_outline(chapters[i][1], head)]
    return MergeResult(artifact=artifact, markdown=markdown, stale_chapters=stale, report=report)
