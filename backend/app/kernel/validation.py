"""Share acceptance criteria across submissions, preflight checks and generated artifact writes."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, replace
from functools import cached_property
from typing import TYPE_CHECKING, Annotated, Any, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.kernel.artifacts import BaseArtifactStore, get_artifact_store, workspace_root
from app.kernel.projection_locks import workspace_owner_task
from app.shared.document_ownership import PAPER_READER_DIR_NAME
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, get_app_path

if TYPE_CHECKING:
    from app.auth.dependencies import CurrentUser

logger = get_logger(__name__)

BASIC_KINDS: frozenset[str] = frozenset(
    {
        "source.slides",
        "source.recording",
        "source.subtitle",
        "source.paper",
        "source.paper_json",
        "slides.pages",
        "slides.page_text",
        "slides.page_analysis",
        "recording.audio",
        "recording.frames",
        "recording.frame",
        "recording.page_analysis",
        "recording.transcript",
        "paper.layout",
        "paper.translation",
    }
)
MAX_ISSUES = 50
MAX_SOURCE_CHARS = 200
T = TypeVar("T")


class ValidationIssue(BaseModel):
    code: str = Field(pattern=r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
    severity: Literal["error", "warning"]
    message: str
    location: str | None = None
    source: str | None = None
    example: str | None = None

    @field_validator("source")
    @classmethod
    def truncate_source(cls, value: str | None) -> str | None:
        return value[:MAX_SOURCE_CHARS] if value is not None else None


class ValidationReport(BaseModel):
    passed: bool
    issues: list[ValidationIssue] = Field(default_factory=list)
    issue_count: int = 0
    metrics: dict[str, float | int | None] = Field(default_factory=dict)


def report_of(
    issues: Iterable[ValidationIssue], metrics: Mapping[str, float | int | None] | None = None
) -> ValidationReport:
    errors: list[ValidationIssue] = []
    warnings: list[ValidationIssue] = []
    count = 0
    for issue in issues:
        count += 1
        bucket = errors if issue.severity == "error" else warnings
        if len(bucket) < MAX_ISSUES:
            bucket.append(issue)
    return ValidationReport(
        passed=not errors,
        issues=(errors + warnings)[:MAX_ISSUES],
        issue_count=count,
        metrics=dict(metrics or {}),
    )


class ValidationOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    language: str | None = None
    skipped_pages: dict[str, Annotated[str, Field(pattern=r"\S")]] = Field(default_factory=dict)


class ValidationContext:
    """Share workspace facts across candidates in a single batch."""

    def __init__(self, workspace: str, options: ValidationOptions | None = None) -> None:
        self.workspace = workspace
        self.options = options or ValidationOptions()
        self.folder = workspace_root(workspace)
        self._facts: dict[str, Any] = {}
        self._failures: dict[str, Exception] = {}

    @cached_property
    def store(self) -> BaseArtifactStore:
        return get_artifact_store()

    def memo(self, name: str, compute: Callable[[], T]) -> T:
        # One failed read answers the whole batch, so 30 pages cost one attempt during a storage fault.
        if name in self._failures:
            raise self._failures[name].with_traceback(None)
        if name not in self._facts:
            try:
                self._facts[name] = compute()
            except Exception as exc:
                self._failures[name] = exc
                raise
        return self._facts[name]


def validation_context(workspace: str, options: ValidationOptions) -> ValidationContext:
    # An absolute folder keeps preflight read-only. Store queries use the canonical workspace id.
    context = ValidationContext(get_app_path(workspace), options)
    context.workspace = workspace
    return context


@dataclass(frozen=True)
class Candidate:
    kind: str
    key: str
    content: Any
    content_ref: dict[str, Any]
    context: ValidationContext


class ValidationUnavailable(RuntimeError):
    """A validation dependency is temporarily unavailable."""


class ScoreRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    model: str = Field(pattern=r"\S")
    provider: str = ""


Scorer = Callable[[Candidate, ScoreRequest, "CurrentUser"], dict[str, Any]]
_scorers: dict[str, Scorer] = {}


def register_scorer(kind: str, fn: Scorer) -> None:
    if kind in _scorers:
        raise ValueError(f"{kind}: scorer already registered")
    _scorers[kind] = fn


def scorer_for(kind: str) -> Scorer | None:
    return _scorers.get(kind)


Validator = Callable[[Candidate], ValidationReport]
_registry: dict[str, Validator] = {}


def validator(*kinds: str) -> Callable[[Validator], Validator]:
    def register(check: Validator) -> Validator:
        pending: dict[str, Validator] = {}
        for kind in kinds:
            if kind in _registry or kind in pending:
                raise ValueError(f"{kind}: validator already registered")
            pending[kind] = check
        _registry.update(pending)
        return check

    return register


def validator_for(kind: str) -> Validator | None:
    return _registry.get(kind)


def remove_validators(kinds: Iterable[str]) -> None:
    for kind in kinds:
        _registry.pop(kind, None)


def validated_kinds() -> frozenset[str]:
    return frozenset(list(_registry))


def source_workspace(candidate: Candidate) -> str:
    workspace = candidate.context.workspace
    if candidate.kind == "paper.translation" and (owner := workspace_owner_task(workspace)):
        return f"users/{owner[0]}/{PAPER_READER_DIR_NAME}/{owner[1]}"
    return workspace


def validate(candidate: Candidate) -> ValidationReport:
    check = validator_for(candidate.kind)
    if check is None:
        raise LookupError(f"Missing validator for {candidate.kind}")
    try:
        source = source_workspace(candidate)
        if source != candidate.context.workspace:
            candidate = replace(candidate, context=validation_context(source, candidate.context.options))
        return check(candidate)
    except StorageReadError as exc:
        raise ValidationUnavailable(str(exc)) from exc


def acceptance(candidate: Candidate) -> dict[str, Any]:
    """Keep generated results available when validation needs a retry."""
    try:
        return validate(candidate).model_dump(mode="json")
    except Exception as exc:
        logger.warning("Artifact validation failed for %s/%s", candidate.kind, candidate.key, exc_info=True)
        return {"passed": None, "issues": [], "issue_count": 0, "metrics": {}, "error": type(exc).__name__}
