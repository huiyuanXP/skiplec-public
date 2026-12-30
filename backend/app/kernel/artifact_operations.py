"""Read artifact heads, content and version history within an owned workspace."""

import base64
import difflib
import json
from functools import partial
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.kernel.artifacts import Artifact, ArtifactContentChanged, BaseArtifactStore, get_artifact_store
from app.kernel.retention import workspace_owned_by

MAX_INLINE_BYTES = 5 * 1024 * 1024
MAX_DIFF_BYTES = 1024 * 1024
Encoding = Literal["json", "text", "base64"]


class WorkspaceInput(ops.OperationInput):
    workspace: str = Field(min_length=1, max_length=1024, description="e.g. users/<username>/tasks/<task_id>")


def owned_workspace(request: WorkspaceInput, caller: ops.OperationCaller) -> str:
    if not workspace_owned_by(request.workspace, caller.user.username):
        raise ops.not_found("Workspace not found")
    return request.workspace


_artifact_read = partial(
    ops.operation, scope="artifacts:read", side_effect="read", idempotent=True, undo="none", mode="sync",
    resolve=owned_workspace,
)


class ArtifactSummary(BaseModel):
    id: str
    workspace: str
    kind: str
    key: str
    version: int
    status: str
    schema_version: int
    producer: str | None
    media_type: str | None
    size: int | None
    sha256: str | None
    created_at: str
    acceptance: dict[str, Any] | None = None


def _summary(artifact: Artifact) -> ArtifactSummary:
    ref = artifact.content_ref or {}
    report = artifact.validation_report if isinstance(artifact.validation_report, dict) else {}
    acceptance = report.get("acceptance")
    return ArtifactSummary(
        id=artifact.id, workspace=artifact.workspace, kind=artifact.kind, key=artifact.key,
        version=artifact.version, status=artifact.status, schema_version=artifact.schema_version,
        producer=artifact.producer, media_type=ref.get("media_type"), size=ref.get("size"),
        sha256=ref.get("sha256"), created_at=artifact.created_at.isoformat(),
        acceptance=acceptance if isinstance(acceptance, dict) else None,
    )


artifact_summary = _summary


class ListArtifacts(WorkspaceInput):
    kind: str | None = None
    limit: int = Field(default=200, ge=1, le=1000)
    offset: int = Field(default=0, ge=0)


class ArtifactList(BaseModel):
    artifacts: list[ArtifactSummary]
    total: int


@_artifact_read(
    "artifact.list", input=ListArtifacts, output=ArtifactList,
    description="List current artifacts in a workspace, optionally by kind, to discover keys for artifact.get.",
)
def list_artifacts(request: ListArtifacts, call: ops.OperationCall) -> ArtifactList:
    heads = get_artifact_store().list_heads(call.target, kind=request.kind)
    page = heads[request.offset : request.offset + request.limit]
    return ArtifactList(artifacts=[_summary(item) for item in page], total=len(heads))


class ArtifactKey(WorkspaceInput):
    kind: str = Field(min_length=1)
    key: str = Field(min_length=1)


class GetArtifact(ArtifactKey):
    version: int | None = Field(default=None, ge=1)


class ArtifactContent(BaseModel):
    artifact: ArtifactSummary
    encoding: Encoding
    content: Any
    content_omitted: bool


def _lookup(store: BaseArtifactStore, workspace: str, request: ArtifactKey, version: int | None) -> Artifact:
    artifact = store.get(workspace, request.kind, request.key, version)
    if artifact is None:
        raise ops.not_found("Artifact not found")
    return artifact


def _encoding(artifact: Artifact) -> Encoding:
    media_type = ((artifact.content_ref or {}).get("media_type") or "").lower()
    if "json" in media_type:
        return "json"
    return "text" if media_type.startswith("text/") else "base64"


def _read(store: BaseArtifactStore, artifact: Artifact, encoding: Encoding) -> Any:
    message = f"Content for {artifact.kind}/{artifact.key}@v{artifact.version} is no longer available"
    try:
        if encoding == "json":
            content = store.read_json(artifact, migrate=False)
        elif encoding == "text":
            content = store.read_text(artifact)
        else:
            content = store.read_bytes(artifact)
    except ArtifactContentChanged as exc:
        raise ops.conflict(message) from exc
    if content is None:
        raise ops.conflict(message)
    return base64.b64encode(content).decode("ascii") if encoding == "base64" else content


@_artifact_read(
    "artifact.get", input=GetArtifact, output=ArtifactContent,
    description="Inspect a specific version or the current head. Content is included for known sizes up to 5 MiB.",
)
def get_artifact(request: GetArtifact, call: ops.OperationCall) -> ArtifactContent:
    store = get_artifact_store()
    artifact = _lookup(store, call.target, request, request.version)
    summary = _summary(artifact)
    encoding = _encoding(artifact)
    omit = summary.size is None or summary.size > MAX_INLINE_BYTES
    content = None if omit else _read(store, artifact, encoding)
    return ArtifactContent(artifact=summary, encoding=encoding, content=content, content_omitted=omit)


class GetHistory(ArtifactKey):
    limit: int = Field(default=50, ge=1, le=200)
    offset: int = Field(default=0, ge=0)


class ArtifactHistory(BaseModel):
    versions: list[ArtifactSummary]
    has_more: bool


@_artifact_read(
    "artifact.history", input=GetHistory, output=ArtifactHistory,
    description="Browse versions newest first to choose a revision to inspect or compare.",
)
def history(request: GetHistory, call: ops.OperationCall) -> ArtifactHistory:
    page = get_artifact_store().history_page(
        call.target, request.kind, request.key, limit=request.limit + 1, offset=request.offset
    )
    return ArtifactHistory(versions=[_summary(item) for item in page[: request.limit]], has_more=len(page) > request.limit)


class DiffArtifacts(ArtifactKey):
    from_version: int = Field(ge=1)
    to_version: int | None = Field(default=None, ge=1)


class ArtifactDiff(BaseModel):
    kind: str
    key: str
    from_version: int
    to_version: int
    changed: bool
    diff: str


def _diff(store: BaseArtifactStore, before: Artifact, after: Artifact) -> str:
    sha = (before.content_ref or {}).get("sha256")
    if sha and sha == (after.content_ref or {}).get("sha256"):
        return ""
    for artifact in (before, after):
        if _encoding(artifact) == "base64":
            raise ops.OperationError("invalid_input", 422, "Binary artifacts cannot be diffed")
        size = (artifact.content_ref or {}).get("size")
        if size is None or size > MAX_DIFF_BYTES:
            raise ops.OperationError("invalid_input", 422, "Diff requires both sizes to be known and at most 1 MiB")

    def lines(artifact: Artifact) -> list[str]:
        encoding = _encoding(artifact)
        value = _read(store, artifact, encoding)
        if encoding == "json":
            value = json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False)
        return value.split("\n") if value else []

    label = f"{before.kind}/{before.key}@v"
    patch = difflib.unified_diff(
        lines(before), lines(after), fromfile=f"{label}{before.version}", tofile=f"{label}{after.version}", lineterm=""
    )
    return "\n".join(patch)


@_artifact_read(
    "artifact.diff", input=DiffArtifacts, output=ArtifactDiff,
    description="Review text or JSON changes between two versions, defaulting the target to the current head.",
)
def diff(request: DiffArtifacts, call: ops.OperationCall) -> ArtifactDiff:
    store = get_artifact_store()
    before = _lookup(store, call.target, request, request.from_version)
    after = _lookup(store, call.target, request, request.to_version)
    patch = _diff(store, before, after)
    return ArtifactDiff(
        kind=request.kind, key=request.key, from_version=before.version, to_version=after.version,
        changed=bool(patch), diff=patch,
    )
