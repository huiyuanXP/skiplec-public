"""Stage candidates, validate outside the projection lock and publish against the observed head."""

import difflib
import hashlib
import json
import os
from collections.abc import Callable
from contextlib import nullcontext
from dataclasses import dataclass
from typing import Any

from app.kernel import operations as ops
from app.kernel import validation
from app.kernel.artifact_legacy import _transcript_lineage
from app.kernel.artifact_operations import MAX_INLINE_BYTES
from app.kernel.artifact_schemas import ArtifactSchemaError, migrate_payload
from app.kernel.artifacts import (
    Artifact,
    ArtifactHeadChanged,
    _json_bytes,
    get_artifact_store,
    head_inputs,
    preserve_context,
    record_text_artifact,
)
from app.kernel.pending_outputs import settle_outputs
from app.kernel.rewind_registry import RewindLockFactory, apply_rewind_hooks, rewind_lock_for
from app.kernel.validation import Candidate, ValidationIssue, ValidationReport, ValidationUnavailable, report_of
from app.notes.note_helpers import MAX_NOTE_CONTENT_LENGTH
from app.notes.note_rewind import preserve_submission_files
from app.notes.search_index import _transaction as search_projection_transaction
from app.persistence.locking import NamedLockTimeout
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler, get_app_path

Inputs = tuple[tuple[str, str], ...]
Prepare = Callable[[ops.OperationCall, str], dict[str, Any] | None]


@dataclass(frozen=True)
class Submission:
    key: str
    inputs: Inputs
    prepare: Prepare


_registry: dict[str, Submission] = {}


def register_submission(kind: str, *, key: str, inputs: Inputs, prepare: Prepare) -> None:
    if kind in _registry:
        raise ValueError(f"{kind}: submission already registered")
    _registry[kind] = Submission(key, inputs, prepare)


def _projection_lock(kind: str) -> RewindLockFactory:
    lock = rewind_lock_for(kind)
    if lock is None:
        raise ops.OperationError("unavailable", 503, f"Missing projection lock for {kind}")
    return lock


def _register_legacy_output(folder: str, kind: str, key: str, files: tuple[str, ...], inputs: Inputs) -> None:
    for name in files:
        try:
            raw = UniversalFileHandler.read_current_file(os.path.join(folder, name))
            if raw is None:
                continue
            lineage: dict[str, Any] | None
            if kind == "recording.transcript":
                raw = _json_bytes({"format": name.rsplit(".", 1)[1], "content": raw})
                lineage = _transcript_lineage(folder, name)
            else:
                # Check readability while preserving the original JSON spelling for undo.
                migrate_payload(kind, json.loads(raw))
                lineage = head_inputs(folder, *inputs) if kind != "paper.translation" else None
            record_text_artifact(
                folder, kind, key, raw, producer="legacy", schema_version=0,
                media_type="application/json; charset=utf-8", input_lineage=lineage,
            )
        except (ValueError, OSError) as exc:
            raise StorageReadError(f"Could not preserve {name}; try again later") from exc
        return


def register_output_submission(
    kind: str, *, key: str, inputs: Inputs, owned_folder: Callable[[ops.OperationCall], str],
    files: tuple[str, ...] = (),
) -> None:
    def prepare(call: ops.OperationCall, key: str) -> None:
        folder = owned_folder(call)
        if call.write is None:
            return
        # Recovery belongs to a separate checkpoint so undo restores the paid or legacy result.
        with preserve_context():
            settle_outputs(folder, kind)
            if not files:
                return
            with _projection_lock(kind)(call.target):
                if get_artifact_store().head(call.target, kind, key) is None:
                    _register_legacy_output(folder, kind, key, files, inputs)

    register_submission(kind, key=key, inputs=inputs, prepare=prepare)


def require_validator(kind: str) -> None:
    if validation.validator_for(kind) is None:
        raise ops.OperationError("invalid_input", 422, f"No validator registered for {kind}")


def schema_failure(kind: str, exc: Exception) -> ValidationReport:
    examples = {
        "slides.page_text": '{"ab12cd34_001": "Title"}',
        "slides.page_analysis": '{"page_001": "Title"}',
        "recording.page_analysis": '{"frame_00_01": "Title"}',
        "recording.transcript": '{"format": "txt", "content": "Introduction"}',
        "recording.frames": '{"frames": ["frame_00_01.jpg"]}',
        "paper.layout": '{"pages": [{"width": 100, "height": 100, "blocks": [{"text": "Title"}]}]}',
        "paper.translation": '{"blocks": {"p0-b1": {"translated_text": "标题"}}}',
    }
    return report_of([
        ValidationIssue(
            code="invalid_schema", severity="error", message=str(exc), location="content",
            example=examples.get(kind, "# Introduction\n\nFirst paragraph."),
        )
    ])


def normalize(kind: str, content: Any) -> tuple[Any, ValidationReport | None]:
    try:
        if kind == "note.final" and not isinstance(content, str):
            raise ArtifactSchemaError("note.final requires Markdown text")
        return migrate_payload(kind, content), None
    except (ValueError, TypeError, OverflowError) as exc:
        return content, schema_failure(kind, exc)


def check(candidate: Candidate) -> ValidationReport:
    try:
        return validation.validate(candidate)
    except ValidationUnavailable as exc:
        raise ops.OperationError("unavailable", 503, str(exc)) from exc


def _lineage(candidate: Candidate, inputs: Inputs) -> dict[str, Any]:
    folder = candidate.context.folder
    if candidate.kind == "note.final":
        for spec in (("note.chapter", "*"), ("note.outline", "outline")):
            if (lineage := head_inputs(folder, spec))["inputs"]:
                return lineage
    elif candidate.kind == "paper.translation":
        # Translations live in the task, while layout and PDF heads live in the paper library.
        workspace = validation.source_workspace(candidate)
        lineage = head_inputs(get_app_path(workspace), *inputs)
        for ref in lineage["inputs"]:
            ref["workspace"] = workspace
        return lineage
    elif candidate.kind == "recording.transcript" and isinstance(candidate.content, dict):
        if candidate.content.get("format") == "txt":
            if (lineage := head_inputs(folder, ("source.subtitle", "*")))["inputs"]:
                return lineage
    return head_inputs(folder, *inputs)


def _sha(head: Artifact | None) -> str | None:
    return (head.content_ref or {}).get("sha256") if head else None


def _conflict(head: Artifact | None) -> ops.OperationError:
    return ops.OperationError(
        "conflict", 409, "The artifact has changed. Read its head with artifact.get and retry.",
        details={"server_version": head.version if head else 0, "server_sha256": _sha(head)},
    )


def _rejected(version: int, report: ValidationReport) -> ops.OperationError:
    return ops.OperationError(
        "validation_failed", 422, "Fix the reported errors and submit again.",
        details={"version": version, "report": report.model_dump(mode="json")},
    )


def _project(artifact: Artifact) -> None:
    try:
        # Release the search row on failure before recovery marks it dirty on a separate connection.
        with search_projection_transaction() if artifact.kind == "note.final" else nullcontext():
            apply_rewind_hooks(artifact.workspace, [artifact])
    except (ops.OperationError, StorageReadError, StorageWriteError, NamedLockTimeout):
        raise
    except Exception as exc:
        raise ops.OperationError("failed", 500, f"Could not project {artifact.kind}") from exc


@dataclass(frozen=True)
class _Review:
    head: Artifact | None
    body: str
    staged: Artifact | None
    report: ValidationReport


def _review(
    call: ops.OperationCall, candidate: Candidate, *, base_version: int, base_sha256: str | None,
) -> _Review:
    kind, key, ctx = candidate.kind, candidate.key, candidate.context
    spec = _registry.get(kind)
    if spec is None:
        raise ops.OperationError("invalid_input", 422, f"Use the corresponding upload or parsing Operation for {kind}")
    if key != spec.key:
        raise ops.OperationError("invalid_input", 422, f"Use key {spec.key} for {kind}")
    require_validator(kind)
    _projection_lock(kind)

    content, invalid = normalize(kind, candidate.content)
    markdown = kind == "note.final" and isinstance(content, str)
    body = content if markdown else _json_bytes(content)
    data = body.encode("utf-8")
    if (markdown and len(body) > MAX_NOTE_CONTENT_LENGTH) or len(data) > MAX_INLINE_BYTES:
        raise ops.OperationError("invalid_input", 422, "Artifact content exceeds the size limit")

    store, workspace = ctx.store, ctx.workspace
    metadata = spec.prepare(call, key) or {}
    head = store.head(workspace, kind, key)
    digest = hashlib.sha256(data).hexdigest()
    identical = head is not None and digest == _sha(head) and invalid is None
    if not identical and ((head.version if head else 0) != base_version or (head and _sha(head) != base_sha256)):
        raise _conflict(head)

    staged = None
    if call.write is not None and not identical:
        staged = store.put_text(
            workspace, kind, key, body, status="staged", producer="operation:artifact.submit",
            media_type="text/markdown; charset=utf-8" if markdown else "application/json; charset=utf-8",
            input_lineage=_lineage(Candidate(kind, key, content, {}, ctx), spec.inputs),
            validation_report=metadata,
        )
    source = head if identical else staged
    ref = (source.content_ref or {}) if source else {"sha256": digest, "size": len(data)}
    report = invalid or check(Candidate(kind, key, content, ref, ctx))
    if not report.passed:
        if staged:
            result = {**metadata, "acceptance": report.model_dump(mode="json")}
            store.settle_staged(workspace, staged.id, accept=False, validation_report=result)
        raise _rejected(source.version if source else base_version, report)
    return _Review(head, body, staged, report)


def preview_submission(
    call: ops.OperationCall, candidate: Candidate, *, base_version: int, base_sha256: str | None,
) -> str:
    review = _review(call, candidate, base_version=base_version, base_sha256=base_sha256)
    head = review.head
    before = ""
    if head:
        store = candidate.context.store
        if head.kind == "note.final":
            previous = store.read_text(head, strict=True)
        else:
            payload = store.read_json(head, migrate=False)
            previous = _json_bytes(payload) if payload is not None else None
        if previous is None:
            raise StorageReadError("Could not read the artifact head")
        before = previous
    label = f"{candidate.kind}/{candidate.key}"
    return "\n".join(difflib.unified_diff(
        before.split("\n") if before else [], review.body.split("\n") if review.body else [],
        fromfile=f"{label}@v{head.version if head else 0}", tofile=f"{label}@candidate", lineterm="",
    ))


def submit(
    call: ops.OperationCall, candidate: Candidate, *, base_version: int, base_sha256: str | None,
) -> tuple[Artifact, ValidationReport, str | None]:
    review = _review(call, candidate, base_version=base_version, base_sha256=base_sha256)
    head, staged, report = review.head, review.staged, review.report
    kind, key, ctx = candidate.kind, candidate.key, candidate.context
    store, workspace = ctx.store, ctx.workspace
    lock = _projection_lock(kind)
    if staged is None:
        assert head is not None
        with lock(workspace):
            current = store.head(workspace, kind, key)
            if not current or current.id != head.id or _sha(current) != _sha(head):
                raise _conflict(current)
            _project(current)
        group = None
        if head.producer == "operation:artifact.submit":
            group = next(
                (r.group_id for r in store.list_workspace_checkpoints(workspace) if r.artifact_id == head.id), None,
            )
        return head, report, group

    result = {**(staged.validation_report or {}), "acceptance": report.model_dump(mode="json")}
    previous_id = head.id if head else None
    with lock(workspace):
        restore_files = preserve_submission_files(staged, first=head is None)
        try:
            accepted = store.settle_staged(
                workspace, staged.id, accept=True, validation_report=result,
                expected_head_id=previous_id, expected_head_sha256=_sha(head),
            )
        except ArtifactHeadChanged as exc:
            store.settle_staged(workspace, staged.id, accept=False, validation_report=result)
            raise _conflict(exc.head) from exc
        try:
            _project(accepted)
        except Exception:
            previous = store.revert_settled(
                workspace, staged.id, previous_id=previous_id, validation_report=result,
            )
            try:
                if previous:
                    _project(previous)
            finally:
                restore_files()
            raise
    assert call.write is not None
    return accepted, report, call.write.group_id
