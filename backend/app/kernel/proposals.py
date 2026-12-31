"""Durable user approval for proposed Operation calls."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal, TypeVar
from uuid import uuid4

from pydantic import AwareDatetime, BaseModel

from app.auth.dependencies import CurrentUser
from app.kernel import operations as ops
from app.persistence.locking import NamedLockTimeout, held_lock, named_lock
from app.shared.document_ownership import PAPER_READER_DIR_NAME, is_valid_document_id
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.user_paths import get_user_app_path

logger = get_logger(__name__)
ProposalStatus = Literal["pending", "applying", "applied", "rejected", "failed"]
ProposalNotice = Literal["term_exists", "term_in_trash"]
_ID = re.compile("[0-9a-f]{32}")


class Proposal(BaseModel):
    id: str
    operation: str
    input: dict[str, Any]
    diff: str | None
    status: ProposalStatus
    writer_type: str
    writer_id: str | None
    writer_label: str | None
    created_at: AwareDatetime
    plugin_id: str | None = None
    target_title: str | None = None
    notice: ProposalNotice | None = None
    decided_at: AwareDatetime | None = None
    result: dict[str, Any] | None = None
    error: str | None = None

    def by_writer(self, caller: ops.OperationCaller) -> bool:
        return (self.writer_type, self.writer_id) == (caller.writer_type, caller.writer_id)


class PendingProposal(BaseModel):
    proposal_id: str
    status: Literal["pending"] = "pending"
    operation: str
    diff: str | None
    notice: ProposalNotice | None = None
    message: str = "Awaiting user confirmation. Use proposal.get with proposal_id to check the outcome."


@dataclass(frozen=True)
class ProposalPreview:
    diff: str | None
    input_updates: dict[str, Any] = field(default_factory=dict)
    notice: ProposalNotice | None = None


_Preview = Callable[[Any, Any, ops.OperationCaller], ProposalPreview | str | None]
_Fn = TypeVar("_Fn", bound=_Preview)
_previews: dict[str, _Preview] = {}


def preview(name: str) -> Callable[[_Fn], _Fn]:
    def register(fn: _Fn) -> _Fn:
        if name in _previews:
            raise ops.OperationDeclarationError(f"{name}: preview already registered")
        _previews[name] = fn
        return fn

    return register


def _preview(op: ops.Operation, request: ops.OperationInput, target: Any, caller: ops.OperationCaller) -> ProposalPreview:
    fn = _previews.get(op.name)
    result = fn(request, target, caller) if fn else None
    return result if isinstance(result, ProposalPreview) else ProposalPreview(result)


def preview_diff(op: ops.Operation, request: ops.OperationInput, target: Any, caller: ops.OperationCaller) -> str | None:
    return _preview(op, request, target, caller).diff


def _target_title(operation: str, payload: dict[str, Any], target: Any, caller: ops.OperationCaller) -> str | None:
    username = caller.user.username
    try:
        if operation == "job.start":
            operation, payload = payload["operation"], payload.get("input", {})
        task_id = payload.get("task_id")
        paper = operation.startswith("paper.")
        if operation in ("checkpoint.rewind", "artifact.submit"):
            # A resolved checkpoint also identifies the workspace when the request omits it.
            workspace = target.workspace if operation == "checkpoint.rewind" else target
            kind = target.artifact_kind if operation == "checkpoint.rewind" else payload["kind"]
            folder, _, task_id = workspace.replace("\\", "/").rpartition("/")
            if folder == f"users/{username}/{PAPER_READER_DIR_NAME}":
                paper = True
            elif folder == f"users/{username}/tasks":
                paper = kind.startswith("paper.")
            else:
                return None
        if not isinstance(task_id, str) or not is_valid_document_id(task_id):
            return None

        if paper:
            from app.paper_reader.storage_service import get_document_metadata, is_paper_reader_document

            if operation == "paper.parse_layout":
                # A retry can identify the paper by a previous parse job ID.
                _, _, task_id = ops.check_job(operation, payload, caller)
            elif operation in ("checkpoint.rewind", "artifact.submit") and not is_paper_reader_document(
                username, task_id, strict=True
            ):
                return None
            title = get_document_metadata(username, task_id).get("display_name")
        else:
            from app.notes.share_helpers import find_note_title

            title = find_note_title(username, task_id)
        return (title.strip() or None) if isinstance(title, str) else None
    except Exception:
        logger.warning("Could not read proposal target title for %s", operation, exc_info=True)
        return None


def _validated_id(proposal_id: str) -> str:
    if not _ID.fullmatch(proposal_id):
        raise ops.not_found("Proposal not found")
    return proposal_id


def _path(username: str, proposal_id: str) -> str:
    return get_user_app_path(username, f".proposals/{_validated_id(proposal_id)}.json")


def _save(username: str, proposal: Proposal) -> None:
    path = _path(username, proposal.id)
    if not UniversalFileHandler.write_file(path, proposal.model_dump_json(), require_s3_sync=True):
        raise StorageWriteError("Could not save proposal; try again later")


class _InvalidProposal(StorageReadError):
    """A damaged record can be isolated while other proposals remain visible."""


def _read(username: str, proposal_id: str) -> Proposal | None:
    try:
        data = UniversalFileHandler.read_stored(_path(username, proposal_id))
        if data is None:
            return None
        proposal = Proposal.model_validate_json(data)
        if proposal.id != proposal_id:
            raise ValueError("Mismatched proposal ID")
        return proposal
    except ValueError as exc:
        raise _InvalidProposal("Could not read proposal; try again later") from exc


def _ids(username: str) -> Iterator[str]:
    try:
        names = UniversalFileHandler.list_tree(get_user_app_path(username, ".proposals"))
    except Exception as exc:
        raise StorageReadError("Could not list proposals; try again later") from exc
    for name in names:
        if name.endswith(".json") and _ID.fullmatch(name[:-5]):
            yield name[:-5]


def has_proposals(username: str) -> bool:
    return next(_ids(username), None) is not None


def get_proposal(user: CurrentUser, proposal_id: str) -> Proposal:
    proposal = _read(user.username, proposal_id)
    if proposal is None:
        raise ops.not_found("Proposal not found")
    return proposal


def list_proposals(user: CurrentUser, status: ProposalStatus | None = None) -> list[Proposal]:
    items = []
    for proposal_id in _ids(user.username):
        try:
            item = _read(user.username, proposal_id)
        except _InvalidProposal:
            logger.warning("Skipping invalid proposal %s", proposal_id)
            continue
        if item is not None and (status is None or item.status == status):
            items.append(item)
    return sorted(items, key=lambda item: item.created_at, reverse=True)


def propose(op: ops.Operation, request: ops.OperationInput, target: Any, caller: ops.OperationCaller) -> PendingProposal:
    reviewed = _preview(op, request, target, caller)
    # Omitted optional fields can have different semantics from explicit defaults.
    payload = request.model_dump(mode="json", exclude_unset=True)
    payload.update(reviewed.input_updates)
    username = caller.user.username
    # JSON distinguishes booleans from numbers even in untyped job arguments.
    canonical = json.dumps(payload, sort_keys=True)
    with named_lock(f"proposals:{username}"):
        for item in list_proposals(caller.user, "pending"):
            if (
                item.by_writer(caller)
                and item.operation == op.name
                and json.dumps(item.input, sort_keys=True) == canonical
            ):
                break
        else:
            item = Proposal(
                id=uuid4().hex,
                status="pending",
                created_at=datetime.now(UTC),
                operation=op.name,
                input=payload,
                diff=reviewed.diff,
                notice=reviewed.notice,
                target_title=_target_title(op.name, payload, target, caller),
                writer_type=caller.writer_type,
                writer_id=caller.writer_id,
                writer_label=caller.writer_label,
                plugin_id=caller.plugin_id,
            )
            _save(username, item)
        return PendingProposal(proposal_id=item.id, operation=item.operation, diff=item.diff, notice=item.notice)


@contextmanager
def _decision(username: str, proposal_id: str) -> Iterator[None]:
    # A live execution owns this lock independently of its database transactions.
    # After a crash the user can reject the abandoned applying record.
    try:
        with held_lock(f"proposal-decision:{username}:{_validated_id(proposal_id)}", wait=False):
            yield
    except NamedLockTimeout as exc:
        raise ops.conflict("Proposal decision in progress") from exc


def apply_proposal(user: CurrentUser, proposal_id: str) -> Proposal:
    with _decision(user.username, proposal_id):
        with named_lock(f"proposals:{user.username}"):
            item = get_proposal(user, proposal_id)
            if item.status != "pending":
                raise ops.conflict("Proposal is no longer pending")
            item.status = "applying"
            item.decided_at = datetime.now(UTC)
            _save(user.username, item)

        caller = ops.OperationCaller(
            user,
            ops.ALL_SCOPES,
            writer_type=item.writer_type,
            writer_id=item.writer_id,
            writer_label=item.writer_label,
            plugin_id=item.plugin_id,
        )
        try:
            result = ops.execute_operation(item.operation, item.input, caller)
            item.result = result.model_dump(mode="json")
            item.status = "applied"
        except ops.OperationError as exc:
            item.status = "failed"
            item.error = str(exc.detail)
        except Exception:
            item.status = "failed"
            item.error = "The operation failed unexpectedly."
            _save(user.username, item)
            raise
        _save(user.username, item)
        return item


def reject_proposal(user: CurrentUser, proposal_id: str) -> Proposal:
    with _decision(user.username, proposal_id), named_lock(f"proposals:{user.username}"):
        item = get_proposal(user, proposal_id)
        if item.status not in ("pending", "applying"):
            raise ops.conflict("Proposal already decided")
        item.status = "rejected"
        item.decided_at = datetime.now(UTC)
        _save(user.username, item)
        return item


def purge_expired(username: str, cutoff: datetime) -> int:
    if cutoff.tzinfo is None:
        cutoff = cutoff.replace(tzinfo=UTC)
    freed = 0
    for proposal_id in _ids(username):
        try:
            item = _read(username, proposal_id)
            if item is not None and item.created_at < cutoff:
                with _decision(username, proposal_id):
                    if not UniversalFileHandler.remove(_path(username, proposal_id), strict=True):
                        raise StorageWriteError("Could not remove expired proposal")
                    freed += len(item.model_dump_json().encode())
        except Exception:
            logger.warning("Could not purge proposal %s", proposal_id)
    return freed
