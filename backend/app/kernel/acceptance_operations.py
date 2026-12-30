"""Expose read-only acceptance checks and checked writes through the Operation registry."""

from typing import Any, Self

from pydantic import BaseModel, Field, JsonValue, model_validator

from app.kernel import operations as ops
from app.kernel.artifact_operations import ArtifactKey, ArtifactSummary, artifact_summary, owned_workspace
from app.kernel.artifact_schemas import BINARY_KINDS, STRUCTURED_JSON_KINDS
from app.kernel.artifact_submission import (
    check,
    normalize,
    preview_submission,
    require_validator,
    schema_failure,
    submit,
)
from app.kernel.artifacts import Artifact, ArtifactStoreError
from app.kernel.proposals import preview
from app.kernel.validation import (
    Candidate,
    ScoreRequest,
    ValidationContext,
    ValidationOptions,
    ValidationReport,
    scorer_for,
    validation_context,
)


class AcceptanceInput(ArtifactKey, ValidationOptions):
    def context(self) -> ValidationContext:
        return validation_context(
            self.workspace, ValidationOptions(language=self.language, skipped_pages=self.skipped_pages),
        )


class ValidateArtifact(AcceptanceInput):
    version: int | None = Field(default=None, ge=1)
    content: JsonValue = None

    @model_validator(mode="after")
    def one_source(self) -> Self:
        if self.version is not None and self.content is not None:
            raise ValueError("Choose either version or content")
        return self


class ScoreArtifact(ValidateArtifact, ScoreRequest):
    pass


class SubmitArtifact(AcceptanceInput):
    content: JsonValue
    base_version: int = Field(ge=0)
    base_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    def candidate(self) -> Candidate:
        return Candidate(self.kind, self.key, self.content, {}, self.context())

    @model_validator(mode="after")
    def require_base_hash(self) -> Self:
        if self.base_version and self.base_sha256 is None:
            raise ValueError("Provide base_sha256 from artifact.get for an existing version")
        if self.content is None:
            raise ValueError("Provide artifact content")
        return self


class CheckedArtifact(BaseModel):
    artifact: ArtifactSummary | None
    report: ValidationReport


class ScoredArtifact(BaseModel):
    artifact: ArtifactSummary | None
    quality: dict[str, Any]


class SubmittedArtifact(BaseModel):
    artifact: ArtifactSummary
    checkpoint_group_id: str | None
    report: ValidationReport


def _resolve(request: ArtifactKey, caller: ops.OperationCaller) -> str:
    if isinstance(request, ScoreArtifact):
        if not caller.allows("artifacts:read"):
            raise ops.OperationError("forbidden", 403, "Missing scope: artifacts:read")
        if scorer_for(request.kind) is None:
            raise ops.OperationError("invalid_input", 422, f"Scoring is unavailable for {request.kind}")
    workspace = owned_workspace(request, caller)
    if "\\" in workspace or any(part in {"", ".", ".."} for part in workspace.split("/")):
        raise ops.not_found("Workspace not found")
    return workspace


def _stored_content(ctx: ValidationContext, artifact: Artifact) -> Any:
    if (artifact.content_ref or {}).get("type") == "reference":
        # Reference validators inspect the original object with its recorded size and path.
        return None
    if artifact.kind in BINARY_KINDS:
        return ctx.store.read_bytes(artifact)
    if artifact.kind in STRUCTURED_JSON_KINDS:
        content = ctx.store.read_json(artifact, migrate=False)
    else:
        content = ctx.store.read_text(artifact, strict=True)
    if content is None:
        raise ops.OperationError("unavailable", 503, "Could not read the artifact content")
    return content


def _content(
    request: ValidateArtifact, workspace: str,
) -> tuple[ArtifactSummary | None, Candidate | ValidationReport]:
    kind, key = request.kind, request.key
    ctx = request.context()
    summary = None
    ref = {}
    if request.content is not None:
        if kind.startswith("source.") or kind == "recording.audio" or kind in BINARY_KINDS:
            raise ops.OperationError("invalid_input", 422, f"Validate a stored {kind} version")
        content, invalid = normalize(kind, request.content)
        if invalid:
            return None, invalid
    else:
        artifact = ctx.store.get(workspace, kind, key, request.version)
        if artifact is None:
            raise ops.not_found("Artifact not found")
        summary = artifact_summary(artifact)
        ref = artifact.content_ref or {}
        try:
            content = _stored_content(ctx, artifact)
        except (ValueError, TypeError, OverflowError) as exc:
            return summary, schema_failure(kind, exc)
    return summary, Candidate(kind, key, content, ref, ctx)


@ops.operation(
    "artifact.validate",
    description="Check candidate content, a stored version or the current head. Use stored versions for files and images.",
    input=ValidateArtifact, output=CheckedArtifact, scope="artifacts:read", side_effect="read",
    idempotent=False, undo="none", mode="sync", resolve=_resolve,
)
def validate_artifact(request: ValidateArtifact, call: ops.OperationCall) -> CheckedArtifact:
    require_validator(request.kind)
    summary, candidate = _content(request, call.target)
    report = candidate if isinstance(candidate, ValidationReport) else check(candidate)
    return CheckedArtifact(artifact=summary, report=report)


@ops.operation(
    "artifact.score",
    description="Run one billable model review of a note.final candidate, stored version or head. Requires artifacts:read.",
    input=ScoreArtifact, output=ScoredArtifact, scope="jobs:run", side_effect="write",
    idempotent=False, undo="none", mode="sync", resolve=_resolve,
)
def score_artifact(request: ScoreArtifact, call: ops.OperationCall) -> ScoredArtifact:
    summary, candidate = _content(request, call.target)
    if isinstance(candidate, ValidationReport):
        raise ops.OperationError("invalid_input", 422, "Invalid artifact content", details=candidate.model_dump())
    scorer = scorer_for(request.kind)
    assert scorer is not None
    return ScoredArtifact(artifact=summary, quality=scorer(candidate, request, call.caller.user))


@preview("artifact.submit")
def _preview_submit(request: SubmitArtifact, target: str, caller: ops.OperationCaller) -> str:
    return preview_submission(
        ops.OperationCall(caller, target, None), request.candidate(),
        base_version=request.base_version, base_sha256=request.base_sha256,
    )


@ops.operation(
    "artifact.submit",
    description="Validate and publish an artifact using the version and sha256 from artifact.get, or version 0 to create.",
    input=SubmitArtifact, output=SubmittedArtifact, scope="artifacts:write", side_effect="write",
    idempotent=True, undo="head", mode="sync", resolve=_resolve,
)
def submit_artifact(request: SubmitArtifact, call: ops.OperationCall) -> SubmittedArtifact:
    try:
        artifact, report, group = submit(
            call, request.candidate(), base_version=request.base_version, base_sha256=request.base_sha256,
        )
    except ArtifactStoreError as exc:
        raise ops.OperationError("unavailable", 503, "Could not persist the artifact") from exc
    return SubmittedArtifact(artifact=artifact_summary(artifact), checkpoint_group_id=group, report=report)
