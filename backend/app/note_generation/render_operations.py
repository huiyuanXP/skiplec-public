"""Check versioned note Markdown against the renderer and the task's parsed sources."""

import hashlib
from typing import Literal, Self

from pydantic import BaseModel, Field, model_validator

from app.kernel import operations as ops
from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import Artifact, get_artifact_store, workspace_for_task_folder
from app.note_generation.chaptered.render_check import CitationSources, check_markdown, citation_sources
from app.note_generation.step_inputs import load_note_sources, resolve_note_folder
from app.notes import note_helpers, note_store
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import StorageReadError

RenderKind = Literal["note.final", "note.merged", "note.repair"]


class RenderSource(ops.OperationInput):
    kind: RenderKind
    key: str | None = Field(default=None, min_length=1)
    version: int | None = Field(default=None, ge=1)


class CheckedSource(ops.OperationInput):
    kind: RenderKind
    key: str = Field(min_length=1)
    version: int = Field(ge=0)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")

    @model_validator(mode="after")
    def legacy_version(self) -> Self:
        if self.version == 0 and (self.kind, self.key) != ("note.final", "note"):
            raise ValueError("Version 0 refers to an unregistered note.final body")
        return self


class RenderCheck(ops.OperationInput):
    task_id: str
    source: RenderSource | CheckedSource = RenderSource(kind="note.final")


class RenderIssue(BaseModel):
    kind: str
    message: str
    source: str


class FailingBlock(BaseModel):
    id: str
    text: str
    issues: list[RenderIssue]


class RenderReport(BaseModel):
    source: CheckedSource
    blocks: list[FailingBlock]
    issue_count: int
    block_count: int


def _citations(task_folder: str) -> CitationSources | None:
    try:
        sources = load_note_sources(task_folder, register=False)
    except ops.OperationError as exc:
        if exc.code != "conflict":
            raise
        return None
    return citation_sources(sources.slides, sources.frames, sources.index(task_folder).duration_sec, sources.aliases)


def _legacy_body(username: str, task_id: str) -> tuple[str, str]:
    name = note_store._find_current_note_file(username, task_id)
    if name.lower().endswith(".html"):
        raise ops.conflict("Render checks only support Markdown notes")
    markdown = note_helpers._read_file_content(username, task_id, name, strict=True)
    if markdown is None:
        raise ops.not_found("Note artifact not found")
    return name, markdown


def register_legacy_body(task_folder: str, username: str, task_id: str) -> None:
    workspace = workspace_for_task_folder(task_folder)
    with note_store.projection_lock(workspace):
        if get_artifact_store().head(workspace, "note.final", "note") is None:
            name, markdown = _legacy_body(username, task_id)
            record_note_final(task_folder, markdown, file_name=name, producer="legacy")


def _read_body(artifact: Artifact) -> str:
    media_type = (artifact.content_ref or {}).get("media_type") or ""
    if media_type.lower().startswith("text/html"):
        raise ops.conflict("Render checks only support Markdown notes")
    # Preserve the original line endings in the digest across legacy registration.
    content = get_artifact_store().read_bytes(artifact)
    if content is None:
        raise StorageReadError("Could not read the note artifact")
    return content.decode("utf-8")


def load_repair_input(task_folder: str, source: CheckedSource) -> tuple[Artifact, str, CitationSources | None]:
    workspace = workspace_for_task_folder(task_folder)
    artifact = get_artifact_store().get(workspace, source.kind, source.key, source.version or None)
    if artifact is None:
        raise ops.not_found("Note artifact not found")
    markdown = _read_body(artifact)
    # Autosaves can amend a version in place, changing which paragraph a block id identifies.
    if hashlib.sha256(markdown.encode()).hexdigest() != source.sha256:
        raise ops.conflict("The note changed since this check. Run note.render_check again.")
    return artifact, markdown, _citations(task_folder)


def _resolve(request: RenderCheck, caller: ops.OperationCaller) -> str:
    return resolve_note_folder(caller.user, request.task_id)


@ops.operation(
    "note.render_check",
    description=(
        "Check KaTeX, Markdown structure and citations for a note's task_id. "
        "Use the current note.final by default or choose a source from artifact.history. "
        "Pass the returned source and failing block ids to note.repair_block."
    ),
    input=RenderCheck,
    output=RenderReport,
    scope="notes:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve,
)
def render_check(request: RenderCheck, call: ops.OperationCall) -> RenderReport:
    source = request.source
    key = source.key or ("blocks" if source.kind == "note.repair" else "note")
    workspace = workspace_for_task_folder(call.target)
    artifact = get_artifact_store().get(workspace, source.kind, key, source.version or None)
    if artifact:
        markdown = _read_body(artifact)
    elif (source.kind, key) == ("note.final", "note") and not source.version:
        _, markdown = _legacy_body(call.caller.user.username, request.task_id)
    else:
        raise ops.not_found("Note artifact not found")
    try:
        checked = check_markdown(markdown, _citations(call.target))
    except AgentBridgeError as exc:
        raise ops.OperationError("unavailable", 503, "Markdown render check unavailable") from exc
    blocks = [
        FailingBlock.model_validate({"id": block["id"], "text": block["text"], "issues": issues})
        for block in checked.blocks
        if (issues := checked.issues[block["id"]])
    ]
    return RenderReport(
        source=CheckedSource(
            kind=source.kind,
            key=key,
            version=artifact.version if artifact else 0,
            sha256=hashlib.sha256(markdown.encode()).hexdigest(),
        ),
        blocks=blocks,
        issue_count=sum(len(block.issues) for block in blocks),
        block_count=len(checked.blocks),
    )
