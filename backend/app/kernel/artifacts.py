"""ArtifactStore: immutable, versioned artifacts registered per task workspace.

A task directory is a workspace. Each artifact is addressed by
``(workspace, kind, key)`` and has strictly increasing immutable versions.
Content lives in object storage through ``UniversalFileHandler``:

* structured artifacts (JSON, markdown, plain text) are written under
  ``.artifacts/structured/<kind>/<key>/v-<token>-<sha12>.<ext>``;
* binary artifacts (page images, frames, audio) are stored in content-addressed
  blobs under ``.artifacts/blobs/<prefix>/<sha256>`` so identical bytes are
  stored once;
* source references point at the original stored task file
  (``.artifacts``-free relative path) with its sha256 and size instead of
  copying the file.

The index lives in ``artifacts`` plus one ``artifact_heads`` row per
``(workspace, kind, key)``. SQLAlchemy (Alembic migrations) and the RDS Data
API (``app.persistence.artifacts`` + ``persistence/sql`` migrations) implement
the same store interface; ``get_artifact_store`` selects one from
``PERSISTENCE_BACKEND``.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
from collections.abc import Callable, Collection, Iterator, Sequence
from contextlib import AbstractContextManager, contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from typing import Any, Protocol, TypeVar
from uuid import uuid4

from sqlalchemy import DateTime, delete, text
from sqlmodel import Session, col, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import ArtifactHeadRow, ArtifactRow, OpRecordRow, WorkspaceMigrationRow
from app.kernel.artifact_schemas import (
    STRUCTURED_JSON_KINDS,
    ArtifactSchemaError,
    current_schema_version,
    migrate_payload,
)
from app.persistence.data_api import DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler, get_app_dir

logger = get_logger(__name__)

_Result = TypeVar("_Result")
_JsonEntry = tuple[str, str, Any] | tuple[str, str, Any, dict[str, Any] | list[Any] | None]

__all__ = [
    "AgentNoteWrite",
    "Artifact",
    "ArtifactContentChanged",
    "ArtifactContentGone",
    "ArtifactError",
    "ArtifactHeadChanged",
    "ArtifactSchemaError",
    "ArtifactStoreError",
    "BytesArtifact",
    "FileArtifactError",
    "OpContext",
    "OpRecord",
    "PreparedArtifact",
    "PruneResult",
    "ReferenceArtifact",
    "artifact_ref",
    "best_effort_record",
    "current_write_context",
    "delete_artifact_workspaces",
    "get_artifact_store",
    "head_inputs",
    "input_lineage_of",
    "pin_source_references",
    "preserve_context",
    "previous_restorable_version",
    "projection_file",
    "protected_version_ids",
    "purge_artifact_kind",
    "read_bytes_artifact",
    "read_json_artifact",
    "read_text_artifact",
    "record_bytes_artifact",
    "record_file_artifact",
    "record_json_artifact",
    "record_json_artifacts",
    "record_reference_artifact",
    "record_reference_artifacts",
    "record_text_artifact",
    "restore_artifact_head",
    "stale_artifacts",
    "supersede_artifact_head",
    "workspace_for_path",
    "workspace_for_task_folder",
    "workspace_root",
    "write_context",
]

STATUSES = ("staged", "accepted", "rejected", "superseded")
WRITER_TYPES = ("user", "run", "plugin")
ARTIFACTS_DIR = ".artifacts"


class ArtifactError(RuntimeError):
    """Base error for artifact operations."""


class FileArtifactError(ArtifactError):
    """A user's artifact file kept outside the store could not be read, written or deleted."""


class ArtifactWriteForbidden(ArtifactError):
    """The caller's write permissions exclude this artifact change."""


class ArtifactStoreError(ArtifactError):
    """A persistence or content storage operation failed."""


class ArtifactContentGone(ArtifactStoreError):
    """A version selected for reuse was removed or amended."""

    def __init__(self, item: PreparedArtifact) -> None:
        super().__init__(f"Artifact {item.reused_from} is no longer available")
        self.item = item


class ArtifactHeadChanged(ArtifactStoreError):
    """The current head differs from the version used for validation or projection."""

    def __init__(self, head: Artifact | None) -> None:
        super().__init__("Artifact head changed")
        self.head = head


class ArtifactContentChanged(ArtifactError):
    """A reference artifact's source file no longer matches its recorded version."""


@dataclass(frozen=True)
class Artifact:
    id: str
    workspace: str
    kind: str
    key: str
    version: int
    content_ref: dict[str, Any] | None
    schema_version: int
    status: str
    validation_report: dict[str, Any] | None = None
    producer: str | None = None
    input_lineage: dict[str, Any] | list[Any] | None = None
    params_hash: str | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC).replace(tzinfo=None))
    updated_at: datetime = field(default_factory=lambda: datetime.now(UTC).replace(tzinfo=None))

    @property
    def failed_acceptance(self) -> dict[str, Any] | None:
        report = self.validation_report
        acceptance = report.get("acceptance") if isinstance(report, dict) else None
        if isinstance(acceptance, dict) and acceptance.get("passed") is False:
            return acceptance
        return None

    @property
    def kept_aside(self) -> bool:
        report = self.validation_report
        return isinstance(report, dict) and report.get("kept_aside") is True


def without_kept_aside(report: dict[str, Any] | None) -> dict[str, Any] | None:
    """Copy a stored report for a new effective version."""
    if not isinstance(report, dict) or "kept_aside" not in report:
        return report
    return {key: value for key, value in report.items() if key != "kept_aside"}


def previous_restorable_version(head: Artifact, history: Sequence[Artifact]) -> Artifact | None:
    """Pick the recovery target from this head's history, which may be ordered by creation time."""
    if head.failed_acceptance is None:
        return None
    return max(
        (
            row for row in history
            if row.version < head.version
            and row.status == "superseded"
            and row.failed_acceptance is None
            and not row.kept_aside
        ),
        key=lambda row: row.version,
        default=None,
    )


def protected_version_ids(artifacts: Sequence[Artifact], head_ids: set[str]) -> set[str]:
    # The version and head snapshots can straddle a save.
    protected = head_ids.copy()
    heads: list[Artifact] = []
    histories: dict[tuple[str, str, str], list[Artifact]] = {}
    for row in artifacts:
        if row.status == "accepted" or row.id in head_ids:
            protected.add(row.id)
            heads.append(row)
        else:
            histories.setdefault((row.workspace, row.kind, row.key), []).append(row)

    for head in heads:
        history = histories.get((head.workspace, head.kind, head.key), [])
        previous = previous_restorable_version(head, history)
        if previous is not None:
            protected.add(previous.id)
    return protected


@dataclass(frozen=True)
class PruneResult:
    artifact_ids: frozenset[str]
    op_records: int
    freed_bytes: int
    released: bool


@dataclass(frozen=True)
class PreparedArtifact:
    """One artifact ready to insert in a single index transaction."""

    kind: str
    key: str
    content_ref: dict[str, Any]
    schema_version: int
    status: str = "accepted"
    validation_report: dict[str, Any] | None = None
    producer: str | None = None
    input_lineage: dict[str, Any] | list[Any] | None = None
    params_hash: str | None = None
    created_at: datetime | None = None
    reused_from: str | None = None


@dataclass(frozen=True)
class OpContext:
    """Writer identity and operation group recorded on every artifact write."""

    writer_type: str
    writer_id: str
    run_id: str | None = None
    group_id: str = field(default_factory=lambda: str(uuid4()))
    staged_only: bool = False


_write_context: ContextVar[OpContext | None] = ContextVar("artifact_write_context", default=None)


@contextmanager
def write_context(op: OpContext | None) -> Iterator[None]:
    """Share writer and group across nested writes for one operation or worker."""
    if op is None:
        yield
        return
    # Nested operations share the outer token restriction even across groups.
    outer = current_write_context()
    if outer is not None and outer.staged_only and not op.staged_only:
        op = replace(op, staged_only=True)
    with _set_context(op):
        yield


@contextmanager
def preserve_context() -> Iterator[None]:
    """Save existing workspace content as a kernel-owned undo baseline."""
    with _set_context(OpContext("plugin", "legacy")):
        yield


@contextmanager
def _set_context(op: OpContext) -> Iterator[None]:
    token = _write_context.set(op)
    try:
        yield
    finally:
        _write_context.reset(token)


def current_write_context() -> OpContext | None:
    return _write_context.get()


@dataclass(frozen=True)
class OpRecord:
    """One artifact write checkpoint."""

    id: str
    workspace: str
    artifact_id: str
    artifact_kind: str
    artifact_key: str
    version_before: int | None
    version_after: int
    writer_type: str
    writer_id: str
    run_id: str | None
    group_id: str
    created_at: datetime = field(default_factory=lambda: datetime.now(UTC).replace(tzinfo=None))


@dataclass(frozen=True)
class AgentNoteWrite:
    workspace: str
    group_id: str
    writer_id: str
    created_at: datetime
    is_head: bool


def resolve_op_context(
    *,
    producer: str | None,
    writer_type: str | None,
    writer_id: str | None,
    run_id: str | None,
    group_id: str | None,
) -> OpContext:
    """Resolve the group independently so explicit writers can share an operation."""
    context = current_write_context()
    if context is not None:
        if group_id is None:
            group_id = context.group_id
        if writer_type is None and writer_id is None and run_id is None:
            writer_type, writer_id, run_id = context.writer_type, context.writer_id, context.run_id

    inferred_type = writer_type
    inferred_id = writer_id
    if inferred_type is None:
        if run_id is not None:
            inferred_type = "run"
        elif producer and (producer == "user" or producer.startswith("user:")):
            inferred_type = "user"
        elif producer and producer.startswith("run:"):
            inferred_type = "run"
        else:
            inferred_type = "plugin"
    if inferred_type not in WRITER_TYPES:
        raise ValueError(f"Unknown writer type: {inferred_type!r}")
    if inferred_id is None:
        if inferred_type == "run":
            inferred_id = run_id or producer or "run"
        else:
            inferred_id = producer or inferred_type
    return OpContext(
        writer_type=inferred_type,
        writer_id=inferred_id,
        run_id=run_id,
        group_id=group_id or str(uuid4()),
        staged_only=context is not None and context.staged_only,
    )


@dataclass(frozen=True)
class BytesArtifact:
    """Input for ``put_bytes_batch``."""

    kind: str
    key: str
    data: bytes
    media_type: str = "application/octet-stream"
    schema_version: int | None = None
    status: str = "accepted"
    validation_report: dict[str, Any] | None = None
    producer: str | None = None
    input_lineage: dict[str, Any] | list[Any] | None = None
    params_hash: str | None = None
    metadata: dict[str, Any] | None = None


@dataclass(frozen=True)
class ReferenceArtifact:
    """Input for ``put_references``: an existing workspace-relative file."""

    kind: str
    key: str
    path: str
    media_type: str = "application/octet-stream"
    size: int | None = None
    sha256: str | None = None
    schema_version: int | None = None
    status: str = "accepted"
    validation_report: dict[str, Any] | None = None
    producer: str | None = None
    input_lineage: dict[str, Any] | list[Any] | None = None
    params_hash: str | None = None
    metadata: dict[str, Any] | None = None


def artifact_ref(artifact: Artifact) -> dict[str, Any]:
    ref: dict[str, Any] = {
        "artifact_id": artifact.id,
        "kind": artifact.kind,
        "key": artifact.key,
        "version": artifact.version,
    }
    sha256 = (artifact.content_ref or {}).get("sha256")
    if sha256:
        ref["sha256"] = sha256
    return ref


def workspace_for_path(path: str) -> str:
    """Stable workspace id for a task directory (relative to app data root when possible)."""
    data_root = os.path.realpath(get_app_dir(""))
    real_path = os.path.realpath(path)
    try:
        relative = os.path.relpath(real_path, data_root)
    except ValueError:
        return real_path.replace("\\", "/")
    if relative == "." or relative.startswith("..") or os.path.isabs(relative):
        return real_path.replace("\\", "/")
    return relative.replace("\\", "/")


def workspace_for_task_folder(task_folder: str) -> str:
    return workspace_for_path(task_folder)


def workspace_root(workspace: str) -> str:
    if os.path.isabs(workspace):
        return workspace
    return get_app_dir(workspace)


def _require_s3_sync(workspace: str) -> bool:
    from app.shared.storage_utils import use_object_storage

    if not use_object_storage():
        return False
    return UniversalFileHandler._get_s3_key_from_path(workspace_root(workspace)) is not None


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _naive_utc_timestamp(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is not None:
        return value.astimezone(UTC).replace(tzinfo=None)
    return value


def _safe_segment(value: str) -> str:
    if not value:
        return "_"
    safe = "".join(ch if (ch.isalnum() or ch in "._-") else f"_{ord(ch):02x}" for ch in value)
    safe = safe.replace("..", "__")
    return safe[:180]


def _structured_extension(media_type: str | None) -> str:
    normalized = (media_type or "").lower()
    if "json" in normalized:
        return "json"
    if "markdown" in normalized:
        return "md"
    if "html" in normalized:
        return "html"
    return "txt"


def _relative_parts(value: Any, message: str) -> list[str]:
    if not isinstance(value, str) or not value or "\x00" in value:
        raise ArtifactStoreError(message)
    normalized = value.replace("\\", "/")
    parts = normalized.split("/")
    if normalized.startswith("/") or any(part in ("", ".", "..") for part in parts):
        raise ArtifactStoreError(message)
    return parts


def _content_abs_path(workspace: str, content_ref: dict[str, Any]) -> str:
    """Resolve internal store content; every internal path must stay under ``.artifacts/``."""
    parts = _relative_parts(content_ref.get("path"), "Artifact content reference escapes the workspace")
    if parts[0] != ARTIFACTS_DIR:
        raise ArtifactStoreError("Artifact content reference must live under .artifacts/")
    return os.path.join(workspace_root(workspace), *parts)


def _reference_abs_path(workspace: str, content_ref: dict[str, Any]) -> str:
    parts = _relative_parts(content_ref.get("path"), "Artifact reference escapes the workspace")
    return os.path.join(workspace_root(workspace), *parts)


def _artifact_abs_path(workspace: str, content_ref: dict[str, Any]) -> str:
    if content_ref.get("type") == "reference":
        return _reference_abs_path(workspace, content_ref)
    return _content_abs_path(workspace, content_ref)


def projection_file(artifact: Artifact) -> str | None:
    metadata = (artifact.content_ref or {}).get("metadata")
    if artifact.kind != "recording.frame" or not isinstance(metadata, dict):
        return None
    try:
        return "/".join(_relative_parts(metadata.get("file"), "Invalid frame projection"))
    except ArtifactStoreError:
        return None


def _internal_path(content_ref: dict[str, Any]) -> str | None:
    if content_ref.get("type") not in ("structured", "blob"):
        return None
    path = content_ref.get("path")
    return path if isinstance(path, str) and path.startswith(f"{ARTIFACTS_DIR}/") else None


def _json_bytes(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)


class ArtifactStore(Protocol):
    def put_text(self, workspace: str, kind: str, key: str, content: str, **kwargs: Any) -> Artifact: ...

    def put_json(self, workspace: str, kind: str, key: str, payload: Any, **kwargs: Any) -> Artifact: ...

    def put_bytes(self, workspace: str, kind: str, key: str, data: bytes, **kwargs: Any) -> Artifact: ...

    def put_bytes_batch(self, workspace: str, entries: Sequence[BytesArtifact], **kwargs: Any) -> list[Artifact]: ...

    def put_references(self, workspace: str, entries: Sequence[ReferenceArtifact]) -> list[Artifact]: ...

    def head(self, workspace: str, kind: str, key: str) -> Artifact | None: ...

    def get(self, workspace: str, kind: str, key: str, version: int | None = None) -> Artifact | None: ...

    def history(self, workspace: str, kind: str, key: str) -> list[Artifact]: ...

    def history_page(
        self,
        workspace: str,
        kind: str,
        key: str,
        *,
        limit: int,
        offset: int,
        exclude_id: str | None = None,
    ) -> list[Artifact]: ...

    def amend_text(
        self,
        workspace: str,
        previous: Artifact,
        content: str,
        *,
        media_type: str,
        validation_report: dict[str, Any] | None = None,
        expected_writer_id: str | None = None,
    ) -> Artifact: ...

    def latest_artifact_writer(self, workspace: str, artifact_id: str) -> tuple[str, str] | None: ...

    def list_heads(
        self,
        workspace: str,
        *,
        kind: str | None = None,
        key: str | None = None,
    ) -> list[Artifact]: ...

    def settle_staged(
        self,
        workspace: str,
        artifact_id: str,
        *,
        accept: bool,
        validation_report: dict[str, Any] | None,
        expected_head_id: str | None = None,
        expected_head_sha256: str | None = None,
    ) -> Artifact: ...

    def revert_settled(
        self,
        workspace: str,
        artifact_id: str,
        *,
        previous_id: str | None,
        validation_report: dict[str, Any] | None = None,
    ) -> Artifact | None: ...

    def supersede_head(self, workspace: str, kind: str, key: str) -> Artifact | None: ...

    def delete_workspaces(self, workspaces: Sequence[str]) -> int: ...

    def get_checkpoint(self, checkpoint_id: str) -> OpRecord | None: ...

    def list_group_checkpoints(self, workspace: str, group_id: str) -> list[OpRecord]: ...

    def list_checkpoints_by_group(self, group_id: str) -> list[OpRecord]: ...

    def list_workspace_checkpoints(self, workspace: str) -> list[OpRecord]: ...

    def list_agent_note_writes(self, owner_username: str, after: datetime) -> list[AgentNoteWrite]: ...

    def list_workspaces_for_owner(self, owner_username: str) -> list[str]: ...

    def list_artifacts(self, workspaces: Sequence[str]) -> list[Artifact]: ...

    def list_head_artifact_ids(self, workspaces: Sequence[str]) -> set[str]: ...

    def list_op_records(self, workspaces: Sequence[str]) -> list[OpRecord]: ...

    def release_content(self, workspace: str, paths: Collection[str]) -> tuple[int, bool]: ...

    def prune_versions(self, workspace: str, candidates: Sequence[Artifact]) -> PruneResult: ...

    def delete_artifacts(self, workspace: str, artifact_ids: Sequence[str]) -> int: ...

    def delete_op_records(self, record_ids: Sequence[str]) -> int: ...

    def clean_lineage_references(self, workspace: str, cleaned_ids: set[str]) -> int: ...

    def is_workspace_migrated(self, workspace: str, name: str) -> bool: ...

    def mark_workspace_migrated(self, workspace: str, name: str, *, migrated_at: datetime | None = None) -> None: ...

    def read_bytes(self, artifact: Artifact) -> bytes | None: ...

    def read_text(self, artifact: Artifact, encoding: str = "utf-8", *, strict: bool = False) -> str | None: ...


_Transaction = SqlTransaction | DataApiTransaction
_WriteGuard = Callable[[_Transaction], None]


def _value_set(transaction: _Transaction) -> str:
    if isinstance(transaction, SqlTransaction) and engine.dialect.name == "sqlite":
        return "SELECT value FROM json_each(:items)"
    return "SELECT value FROM jsonb_array_elements_text(CAST(:items AS jsonb))"


def _check_reused_content(transaction: _Transaction, workspace: str, items: Sequence[PreparedArtifact]) -> None:
    sources = [item for item in items if item.reused_from is not None]
    if not sources:
        return
    rows = transaction.query(
        "SELECT id, content_ref ->> 'path' AS path FROM artifacts "
        f"WHERE workspace = CAST(:workspace AS TEXT) AND id IN ({_value_set(transaction)})",
        {"workspace": workspace, "items": json.dumps([item.reused_from for item in sources])},
    )
    paths = {row["id"]: row["path"] for row in rows}
    for item in sources:
        if item.reused_from not in paths or paths[item.reused_from] != item.content_ref.get("path"):
            raise ArtifactContentGone(item)


class BaseArtifactStore:
    """Content I/O shared by the SQLAlchemy and Data API artifact stores.

    Subclasses implement ``_write_prepared_batch`` and the read/deletion hooks.
    """

    def _locked_transaction(self, workspace: str) -> AbstractContextManager[_Transaction]:
        raise NotImplementedError

    def release_content(self, workspace: str, paths: Collection[str]) -> tuple[int, bool]:
        """Remove files whose last reference is gone, excluding writers until removal finishes.

        Returns the bytes of confirmed removals and whether every file outcome is certain.
        """
        pending = {path.replace("\\", "/") for path in paths}
        if not pending:
            return 0, True
        # Staged writes can leave unreferenced structured files after rollback.
        if any(not path.startswith(f"{ARTIFACTS_DIR}/structured/") for path in pending):
            require_unrestricted_write()
        freed = 0
        released = True
        with self._locked_transaction(workspace) as transaction:
            rows = transaction.query(
                f"""
                SELECT DISTINCT path FROM (
                    SELECT replace(content_ref ->> 'path', :separator, '/') AS path FROM artifacts
                    WHERE workspace = CAST(:workspace AS TEXT)
                    UNION ALL
                    SELECT replace(content_ref -> 'metadata' ->> 'file', :separator, '/') AS path
                    FROM artifacts WHERE workspace = CAST(:workspace AS TEXT) AND kind = 'recording.frame'
                ) refs WHERE path IN ({_value_set(transaction)})
                """,
                {"workspace": workspace, "items": json.dumps(list(pending)), "separator": "\\"},
            )
            pending.difference_update(row["path"] for row in rows)
            for relative in pending:
                try:
                    path = _reference_abs_path(workspace, {"path": relative})
                    size = UniversalFileHandler.getsize(path)
                    if size is None:
                        released = False
                        continue
                    if UniversalFileHandler.remove(path, strict=_require_s3_sync(workspace)):
                        freed += size
                    else:
                        released = False
                        logger.warning("Could not remove unreferenced artifact file %s", path)
                except Exception:
                    released = False
                    logger.warning("Could not remove artifact file %s in %s", relative, workspace, exc_info=True)
        return freed, released

    def _try_release_content(self, workspace: str, paths: Collection[str]) -> int:
        # A lost commit receipt leaves the index authoritative about which files survived.
        try:
            freed, _ = self.release_content(workspace, paths)
            return freed
        except Exception:
            logger.warning("Could not verify artifact file references in %s", workspace, exc_info=True)
            return 0

    def prune_versions(self, workspace: str, candidates: Sequence[Artifact]) -> PruneResult:
        """Recheck a retention snapshot under the writer lock and release files after commit."""
        require_unrestricted_write()
        snapshots = {row.id: row for row in candidates if row.workspace == workspace}
        if not snapshots:
            return PruneResult(frozenset(), 0, 0, True)
        with self._locked_transaction(workspace) as transaction:
            params = {"workspace": workspace}
            rows = transaction.query("SELECT * FROM artifacts WHERE workspace = CAST(:workspace AS TEXT)", params)
            current = [_artifact_from_mapping(row) for row in rows]
            heads = transaction.query(
                "SELECT artifact_id FROM artifact_heads WHERE workspace = CAST(:workspace AS TEXT)", params
            )
            protected = protected_version_ids(current, {row["artifact_id"] for row in heads})
            targets = {
                row.id
                for row in current
                if row.id not in protected
                and (snapshot := snapshots.get(row.id)) is not None
                and snapshot.status == row.status
                and snapshot.updated_at == row.updated_at
                and (snapshot.content_ref or {}).get("path") == (row.content_ref or {}).get("path")
            }
            if not targets:
                return PruneResult(frozenset(), 0, 0, True)
            values = _value_set(transaction)
            deleted = transaction.query(
                f"DELETE FROM artifacts WHERE workspace = CAST(:workspace AS TEXT) AND id IN ({values}) "
                "AND NOT EXISTS (SELECT 1 FROM artifact_heads WHERE artifact_id = artifacts.id) RETURNING id",
                {**params, "items": json.dumps(list(targets))},
            )
            cleaned = {row["id"] for row in deleted}
            records = transaction.execute(
                f"DELETE FROM op_records WHERE workspace = CAST(:workspace AS TEXT) AND artifact_id IN ({values})",
                {**params, "items": json.dumps(list(cleaned))},
            )
            paths: set[str] = set()
            for artifact in current:
                if artifact.id in cleaned:
                    ref = artifact.content_ref or {}
                    if path := _internal_path(ref):
                        paths.add(path)
                    if ref.get("type") != "reference" and (projection := projection_file(artifact)):
                        paths.add(projection)
                    continue
                lineage = _mark_lineage_cleaned(artifact.input_lineage, cleaned)
                if lineage is not None:
                    # Superseded versions age from updated_at, independent of lineage cleanup.
                    sqlite = isinstance(transaction, SqlTransaction) and engine.dialect.name == "sqlite"
                    value = ":lineage" if sqlite else "CAST(:lineage AS jsonb)"
                    transaction.execute(
                        f"UPDATE artifacts SET input_lineage = {value} WHERE id = CAST(:id AS TEXT)",
                        {"id": artifact.id, "lineage": json.dumps(lineage)},
                    )
        try:
            freed, released = self.release_content(workspace, paths)
        except Exception:
            logger.warning("Could not verify artifact file references in %s", workspace, exc_info=True)
            freed, released = 0, False
        return PruneResult(frozenset(cleaned), records, freed, released)

    # ---- content operations -------------------------------------------------

    def _accepts_item(self, item: PreparedArtifact, basic_kinds: frozenset[str]) -> bool:
        if item.status != "accepted":
            return False
        if item.kind not in basic_kinds or item.kind.startswith("source."):
            return False
        if item.validation_report is not None:
            return False
        if item.producer in {"legacy", "migration"}:
            return False
        if item.schema_version != current_schema_version(item.kind):
            return False
        lineage = item.input_lineage
        if isinstance(lineage, dict) and "migration" in lineage:
            return False
        return True

    @staticmethod
    def _candidate_content(content: Any) -> Any:
        if isinstance(content, str):
            try:
                return json.loads(content)
            except ValueError:
                return content
        return content

    def _accept_prepared(
        self,
        workspace: str,
        prepared: Sequence[PreparedArtifact],
        contents: Sequence[Any],
    ) -> list[PreparedArtifact]:
        from app.kernel.validation import BASIC_KINDS, Candidate, ValidationContext, acceptance

        items = list(prepared)
        if not any(self._accepts_item(item, BASIC_KINDS) for item in items):
            return items
        try:
            import app.validator_catalog  # noqa: F401  register validators in every process
        except Exception:
            logger.warning("Could not load validators for %s", workspace, exc_info=True)
            return items
        context = ValidationContext(workspace)
        result: list[PreparedArtifact] = []
        for item, content in zip(items, contents, strict=True):
            if not self._accepts_item(item, BASIC_KINDS):
                result.append(item)
                continue
            try:
                candidate = Candidate(item.kind, item.key, content, item.content_ref, context)
                report = {"acceptance": acceptance(candidate)}
            except Exception:
                logger.warning("Could not validate %s/%s", item.kind, item.key, exc_info=True)
                result.append(item)
                continue
            result.append(replace(item, validation_report=report))
        return result

    def put_text(
        self,
        workspace: str,
        kind: str,
        key: str,
        content: str,
        *,
        media_type: str = "text/plain; charset=utf-8",
        schema_version: int | None = None,
        status: str = "accepted",
        validation_report: dict[str, Any] | None = None,
        producer: str | None = None,
        input_lineage: dict[str, Any] | list[Any] | None = None,
        params_hash: str | None = None,
        metadata: dict[str, Any] | None = None,
        writer_type: str | None = None,
        writer_id: str | None = None,
        run_id: str | None = None,
        group_id: str | None = None,
        created_at: datetime | None = None,
        guard: _WriteGuard | None = None,
    ) -> Artifact:
        _validate_status(status)
        op = resolve_op_context(
            producer=producer, writer_type=writer_type, writer_id=writer_id, run_id=run_id, group_id=group_id
        )
        if schema_version is None or schema_version >= current_schema_version(kind):
            schema_version = current_schema_version(kind)
        data = content.encode("utf-8")
        sha = hashlib.sha256(data).hexdigest()
        extension = _structured_extension(media_type)
        rel_path = (
            f"{ARTIFACTS_DIR}/structured/{_safe_segment(kind)}/{_safe_segment(key)}/"
            f"v-{uuid4().hex}-{sha[:12]}.{extension}"
        )
        abs_path = os.path.join(workspace_root(workspace), rel_path.replace("/", os.sep))
        try:
            written = UniversalFileHandler.write_file(
                abs_path,
                content,
                require_s3_sync=_require_s3_sync(workspace),
                sync_search_index=False,
                content_type=media_type,
            )
            if not written:
                raise ArtifactStoreError(f"Could not write artifact content for {kind}/{key}")
            content_ref: dict[str, Any] = {
                "type": "structured",
                "path": rel_path,
                "sha256": sha,
                "size": len(data),
                "media_type": media_type,
            }
            if metadata:
                content_ref["metadata"] = metadata
            prepared = PreparedArtifact(
                kind=kind,
                key=key,
                content_ref=content_ref,
                schema_version=schema_version,
                status=status,
                validation_report=validation_report,
                producer=producer,
                input_lineage=input_lineage,
                params_hash=params_hash,
                created_at=_naive_utc_timestamp(created_at),
            )
            content_value = self._candidate_content(content) if kind in STRUCTURED_JSON_KINDS else content
            prepared = self._accept_prepared(workspace, [prepared], [content_value])[0]
            return self._write_prepared_batch(workspace, [prepared], op=op, guard=guard)[0]
        except Exception:
            self._try_release_content(workspace, [rel_path])
            raise

    def put_json(
        self,
        workspace: str,
        kind: str,
        key: str,
        payload: Any,
        *,
        schema_version: int | None = None,
        normalize: bool = True,
        **kwargs: Any,
    ) -> Artifact:
        target_version = schema_version if schema_version is not None else current_schema_version(kind)
        if normalize and target_version >= current_schema_version(kind):
            try:
                payload = migrate_payload(kind, payload)
            except ArtifactSchemaError:
                raise
            except Exception as exc:
                raise ArtifactSchemaError(f"Invalid payload for {kind}: {exc}") from exc
        media_type = kwargs.pop("media_type", "application/json; charset=utf-8")
        return self.put_text(
            workspace,
            kind,
            key,
            _json_bytes(payload),
            media_type=media_type,
            schema_version=target_version,
            **kwargs,
        )

    def put_json_batch(
        self,
        workspace: str,
        entries: Sequence[_JsonEntry],
        *,
        schema_version: int | None = None,
        normalize: bool = True,
        media_type: str = "application/json; charset=utf-8",
        status: str = "accepted",
        validation_report: dict[str, Any] | None = None,
        producer: str | None = None,
        input_lineage: dict[str, Any] | list[Any] | None = None,
        params_hash: str | None = None,
        writer_type: str | None = None,
        writer_id: str | None = None,
        run_id: str | None = None,
        group_id: str | None = None,
    ) -> list[Artifact]:
        items = list(entries)
        if not items:
            return []
        _validate_status(status)
        op = resolve_op_context(
            producer=producer, writer_type=writer_type, writer_id=writer_id, run_id=run_id, group_id=group_id
        )
        prepared: list[PreparedArtifact] = []
        contents: list[Any] = []
        written_paths: list[str] = []
        try:
            for entry in items:
                kind, key, payload = entry[:3]
                lineage = entry[3] if len(entry) == 4 else input_lineage
                target_version = schema_version if schema_version is not None else current_schema_version(kind)
                if normalize and target_version >= current_schema_version(kind):
                    payload = migrate_payload(kind, payload)
                body = _json_bytes(payload)
                data = body.encode("utf-8")
                sha = hashlib.sha256(data).hexdigest()
                extension = _structured_extension(media_type)
                rel_path = (
                    f"{ARTIFACTS_DIR}/structured/{_safe_segment(kind)}/{_safe_segment(key)}/"
                    f"v-{uuid4().hex}-{sha[:12]}.{extension}"
                )
                abs_path = os.path.join(workspace_root(workspace), rel_path.replace("/", os.sep))
                written_paths.append(rel_path)
                if not UniversalFileHandler.write_file(
                    abs_path,
                    body,
                    require_s3_sync=_require_s3_sync(workspace),
                    sync_search_index=False,
                    content_type=media_type,
                ):
                    raise ArtifactStoreError(f"Could not write artifact content for {kind}/{key}")
                prepared.append(
                    PreparedArtifact(
                        kind=kind,
                        key=key,
                        content_ref={
                            "type": "structured",
                            "path": rel_path,
                            "sha256": sha,
                            "size": len(data),
                            "media_type": media_type,
                        },
                        schema_version=target_version,
                        status=status,
                        validation_report=validation_report,
                        producer=producer,
                        input_lineage=lineage,
                        params_hash=params_hash,
                    )
                )
                contents.append(payload)
            prepared = self._accept_prepared(workspace, prepared, contents)
            return self._write_prepared_batch(workspace, prepared, op=op)
        except Exception:
            self._try_release_content(workspace, written_paths)
            raise

    def put_bytes(
        self,
        workspace: str,
        kind: str,
        key: str,
        data: bytes,
        *,
        media_type: str = "application/octet-stream",
        schema_version: int | None = None,
        status: str = "accepted",
        validation_report: dict[str, Any] | None = None,
        producer: str | None = None,
        input_lineage: dict[str, Any] | list[Any] | None = None,
        params_hash: str | None = None,
        metadata: dict[str, Any] | None = None,
        writer_type: str | None = None,
        writer_id: str | None = None,
        run_id: str | None = None,
        group_id: str | None = None,
    ) -> Artifact:
        return self.put_bytes_batch(
            workspace,
            [
                BytesArtifact(
                    kind=kind,
                    key=key,
                    data=data,
                    media_type=media_type,
                    schema_version=schema_version,
                    status=status,
                    validation_report=validation_report,
                    producer=producer,
                    input_lineage=input_lineage,
                    params_hash=params_hash,
                    metadata=metadata,
                )
            ],
            check_existing=True,
            writer_type=writer_type,
            writer_id=writer_id,
            run_id=run_id,
            group_id=group_id,
        )[0]

    def put_bytes_batch(
        self,
        workspace: str,
        entries: Sequence[BytesArtifact],
        *,
        check_existing: bool = False,
        producer: str | None = None,
        writer_type: str | None = None,
        writer_id: str | None = None,
        run_id: str | None = None,
        group_id: str | None = None,
    ) -> list[Artifact]:
        items = list(entries)
        if not items:
            return []
        op = resolve_op_context(
            producer=producer or next((item.producer for item in items if item.producer), None),
            writer_type=writer_type,
            writer_id=writer_id,
            run_id=run_id,
            group_id=group_id,
        )
        for item in items:
            _validate_status(item.status)
            if not isinstance(item.data, (bytes, bytearray)):
                raise TypeError("put_bytes_batch requires bytes")
        raw_by_sha: dict[str, tuple[bytes, str, str, str]] = {}
        for item in items:
            raw = bytes(item.data)
            sha = hashlib.sha256(raw).hexdigest()
            if sha not in raw_by_sha:
                raw_by_sha[sha] = (raw, item.media_type, item.kind, item.key)

        sync = _require_s3_sync(workspace)

        def ensure_blobs(check: bool) -> set[str]:
            existing: set[str] = set()
            for sha, (raw, media_type, kind, key) in raw_by_sha.items():
                path = os.path.join(workspace_root(workspace), ARTIFACTS_DIR, "blobs", sha[:2], sha)
                if check:
                    present = (
                        UniversalFileHandler.get_file_info(path, strict=True) is not None
                        if sync
                        else UniversalFileHandler.exists(path)
                    )
                    if present:
                        existing.add(sha)
                        continue
                if not UniversalFileHandler.write_bytes(path, raw, content_type=media_type, require_s3_sync=sync):
                    raise ArtifactStoreError(f"Could not write binary artifact content for {kind}/{key}")
            return existing

        existing = ensure_blobs(check_existing)
        seen: set[str] = set()
        prepared: list[PreparedArtifact] = []
        contents: list[Any] = []
        for item in items:
            raw = bytes(item.data)
            sha = hashlib.sha256(raw).hexdigest()
            blob_rel = f"{ARTIFACTS_DIR}/blobs/{sha[:2]}/{sha}"
            deduplicated = sha in existing or sha in seen
            seen.add(sha)
            content_ref: dict[str, Any] = {
                "type": "blob",
                "path": blob_rel,
                "sha256": sha,
                "size": len(raw),
                "media_type": item.media_type,
                "deduplicated": deduplicated,
            }
            if item.metadata:
                content_ref["metadata"] = item.metadata
            prepared.append(
                PreparedArtifact(
                    kind=item.kind,
                    key=item.key,
                    content_ref=content_ref,
                    schema_version=(
                        item.schema_version if item.schema_version is not None else current_schema_version(item.kind)
                    ),
                    status=item.status,
                    validation_report=item.validation_report,
                    producer=item.producer,
                    input_lineage=item.input_lineage,
                    params_hash=item.params_hash,
                )
            )
            contents.append(raw)
        prepared = self._accept_prepared(workspace, prepared, contents)
        written = self._write_prepared_batch(workspace, prepared, op=op)
        # Retention can remove a shared blob before commit. The committed rows now protect it.
        ensure_blobs(True)
        return written

    def put_references(
        self,
        workspace: str,
        entries: Sequence[ReferenceArtifact],
        *,
        writer_type: str | None = None,
        writer_id: str | None = None,
        run_id: str | None = None,
        group_id: str | None = None,
    ) -> list[Artifact]:
        items = list(entries)
        if not items:
            return []
        op = resolve_op_context(
            producer=next((item.producer for item in items if item.producer), None),
            writer_type=writer_type,
            writer_id=writer_id,
            run_id=run_id,
            group_id=group_id,
        )
        prepared: list[PreparedArtifact] = []
        contents: list[Any] = []
        for item in items:
            _validate_status(item.status)
            parts = _relative_parts(item.path, "Artifact reference escapes the workspace")
            if parts[0] == ARTIFACTS_DIR:
                raise ArtifactStoreError("A source reference must point at the original task file")
            content_ref: dict[str, Any] = {
                "type": "reference",
                "path": "/".join(parts),
                "media_type": item.media_type,
            }
            if item.sha256 is not None:
                content_ref["sha256"] = item.sha256
            if item.size is not None:
                content_ref["size"] = item.size
            if item.metadata:
                content_ref["metadata"] = item.metadata
            prepared.append(
                PreparedArtifact(
                    kind=item.kind,
                    key=item.key,
                    content_ref=content_ref,
                    schema_version=(
                        item.schema_version if item.schema_version is not None else current_schema_version(item.kind)
                    ),
                    status=item.status,
                    validation_report=item.validation_report,
                    producer=item.producer,
                    input_lineage=item.input_lineage,
                    params_hash=item.params_hash,
                )
            )
            contents.append(None)
        prepared = self._accept_prepared(workspace, prepared, contents)
        return self._write_prepared_batch(workspace, prepared, op=op)

    def history_page(
        self,
        workspace: str,
        kind: str,
        key: str,
        *,
        limit: int,
        offset: int,
        exclude_id: str | None = None,
    ) -> list[Artifact]:
        raise NotImplementedError

    def amend_text(
        self,
        workspace: str,
        previous: Artifact,
        content: str,
        *,
        media_type: str,
        validation_report: dict[str, Any] | None = None,
        expected_writer_id: str | None = None,
    ) -> Artifact:
        """Replace the current head version's content in place without adding a version or OpRecord."""
        require_unrestricted_write()
        data = content.encode("utf-8")
        sha = hashlib.sha256(data).hexdigest()
        extension = _structured_extension(media_type)
        rel_path = (
            f"{ARTIFACTS_DIR}/structured/{_safe_segment(previous.kind)}/{_safe_segment(previous.key)}/"
            f"v-{uuid4().hex}-{sha[:12]}.{extension}"
        )
        abs_path = os.path.join(workspace_root(workspace), rel_path.replace("/", os.sep))
        old_ref = previous.content_ref or {}
        old_path = _internal_path(old_ref)
        replaced = [old_path] if old_path else []
        try:
            written = UniversalFileHandler.write_file(
                abs_path,
                content,
                require_s3_sync=_require_s3_sync(workspace),
                sync_search_index=False,
                content_type=media_type,
            )
            if not written:
                raise ArtifactStoreError(f"Could not write amended artifact content for {previous.kind}/{previous.key}")
            content_ref: dict[str, Any] = {
                "type": "structured",
                "path": rel_path,
                "sha256": sha,
                "size": len(data),
                "media_type": media_type,
            }
            if isinstance(old_ref.get("metadata"), dict):
                content_ref["metadata"] = old_ref["metadata"]
            updated = self._update_artifact_content(
                workspace,
                previous.id,
                expected_kind=previous.kind,
                expected_key=previous.key,
                content_ref=content_ref,
                validation_report=validation_report,
                expected_writer_id=expected_writer_id,
            )
        except Exception:
            self._try_release_content(workspace, [*replaced, rel_path])
            raise
        self._try_release_content(workspace, replaced)
        return updated

    def _update_artifact_content(
        self,
        workspace: str,
        artifact_id: str,
        *,
        expected_kind: str,
        expected_key: str,
        content_ref: dict[str, Any],
        validation_report: dict[str, Any] | None,
        expected_writer_id: str | None = None,
    ) -> Artifact:
        raise NotImplementedError

    def latest_artifact_writer(self, workspace: str, artifact_id: str) -> tuple[str, str] | None:
        raise NotImplementedError

    def read_bytes(self, artifact: Artifact) -> bytes | None:
        content_ref = artifact.content_ref or {}
        if not content_ref:
            return None
        path = _artifact_abs_path(artifact.workspace, content_ref)
        raw = UniversalFileHandler.read_bytes(path, local_first=True)
        if raw is not None and content_ref.get("type") == "reference":
            expected_size = content_ref.get("size")
            if isinstance(expected_size, int) and len(raw) != expected_size:
                raise ArtifactContentChanged(
                    f"Reference artifact {artifact.kind}/{artifact.key} changed size "
                    f"({expected_size} -> {len(raw)})"
                )
            expected_sha256 = content_ref.get("sha256")
            if not isinstance(expected_sha256, str) or not expected_sha256:
                expected_sha256 = self._resolve_unpinned_sha256(artifact, str(content_ref.get("path")))
            if expected_sha256 and hashlib.sha256(raw).hexdigest() != expected_sha256:
                raise ArtifactContentChanged(f"Reference artifact {artifact.kind}/{artifact.key} changed content")
        return raw

    def _resolve_unpinned_sha256(self, artifact: Artifact, path: str) -> str | None:
        # The version can be pinned between the caller's lookup and the file read.
        history = self.history(artifact.workspace, artifact.kind, artifact.key)
        recorded = next((version for version in history if version.id == artifact.id), artifact)
        sha256 = (recorded.content_ref or {}).get("sha256")
        if isinstance(sha256, str) and sha256:
            return sha256
        if any(
            version.version > artifact.version
            and (candidate := version.content_ref or {}).get("type") == "reference"
            and candidate.get("path") == path
            for version in history
        ):
            raise ArtifactContentChanged(
                f"Reference artifact {artifact.kind}/{artifact.key} cannot be proven unchanged "
                f"because a newer version references {path}"
            )
        return None

    def read_text(self, artifact: Artifact, encoding: str = "utf-8", *, strict: bool = False) -> str | None:
        """``strict`` raises StorageReadError when a structured artifact's stored content cannot be read."""
        content_ref = artifact.content_ref or {}
        if not content_ref:
            return None
        if content_ref.get("type") == "reference":
            raw = self.read_bytes(artifact)
            return raw.decode(encoding) if raw is not None else None
        path = _artifact_abs_path(artifact.workspace, content_ref)
        if strict:
            raw = UniversalFileHandler.read_bytes(path, strict=True)
            return raw.decode(encoding) if raw is not None else None
        return UniversalFileHandler.read_file(path, encoding=encoding)

    def read_json(self, artifact: Artifact, *, migrate: bool = True) -> Any:
        content_ref = artifact.content_ref or {}
        raw = self.read_text(artifact)
        if raw is None:
            return None
        try:
            payload: Any = json.loads(raw)
        except json.JSONDecodeError:
            payload = raw
        current = current_schema_version(artifact.kind)
        needs_migration = artifact.schema_version < current
        if not needs_migration:
            return migrate_payload(artifact.kind, payload)
        try:
            migrated = migrate_payload(artifact.kind, payload)
        except ArtifactSchemaError:
            raise
        except Exception as exc:
            raise ArtifactSchemaError(f"Could not migrate {artifact.kind} from schema {artifact.schema_version}") from exc
        if migrate and content_ref.get("type") == "structured":
            self.put_json(
                artifact.workspace,
                artifact.kind,
                artifact.key,
                migrated,
                schema_version=current,
                producer=artifact.producer or "migration",
                input_lineage={
                    "inputs": [artifact_ref(artifact)],
                    "migration": f"{artifact.schema_version}->{current}",
                },
            )
        return migrated

    # ---- index hooks (implemented by backends) -------------------------------

    def _write_prepared_batch(
        self,
        workspace: str,
        prepared: Sequence[PreparedArtifact],
        *,
        op: OpContext | None = None,
        guard: _WriteGuard | None = None,
    ) -> list[Artifact]:
        raise NotImplementedError

    def head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        raise NotImplementedError

    def get(self, workspace: str, kind: str, key: str, version: int | None = None) -> Artifact | None:
        raise NotImplementedError

    def history(self, workspace: str, kind: str, key: str) -> list[Artifact]:
        raise NotImplementedError

    def list_heads(
        self, workspace: str, *, kind: str | None = None, key: str | None = None
    ) -> list[Artifact]:
        raise NotImplementedError

    def settle_staged(
        self,
        workspace: str,
        artifact_id: str,
        *,
        accept: bool,
        validation_report: dict[str, Any] | None,
        expected_head_id: str | None = None,
        expected_head_sha256: str | None = None,
    ) -> Artifact:
        raise NotImplementedError

    def revert_settled(
        self,
        workspace: str,
        artifact_id: str,
        *,
        previous_id: str | None,
        validation_report: dict[str, Any] | None = None,
    ) -> Artifact | None:
        raise NotImplementedError

    def supersede_head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        raise NotImplementedError

    def delete_workspaces(self, workspaces: Sequence[str]) -> int:
        raise NotImplementedError

    def get_checkpoint(self, checkpoint_id: str) -> OpRecord | None:
        raise NotImplementedError

    def list_group_checkpoints(self, workspace: str, group_id: str) -> list[OpRecord]:
        raise NotImplementedError

    def list_checkpoints_by_group(self, group_id: str) -> list[OpRecord]:
        raise NotImplementedError

    def list_workspace_checkpoints(self, workspace: str) -> list[OpRecord]:
        raise NotImplementedError

    def list_agent_note_writes(self, owner_username: str, after: datetime) -> list[AgentNoteWrite]:
        raise NotImplementedError

    def list_workspaces_for_owner(self, owner_username: str) -> list[str]:
        raise NotImplementedError

    def list_artifacts(self, workspaces: Sequence[str]) -> list[Artifact]:
        raise NotImplementedError

    def list_head_artifact_ids(self, workspaces: Sequence[str]) -> set[str]:
        raise NotImplementedError

    def list_op_records(self, workspaces: Sequence[str]) -> list[OpRecord]:
        raise NotImplementedError

    def delete_artifacts(self, workspace: str, artifact_ids: Sequence[str]) -> int:
        raise NotImplementedError

    def delete_op_records(self, record_ids: Sequence[str]) -> int:
        raise NotImplementedError

    def clean_lineage_references(self, workspace: str, cleaned_ids: set[str]) -> int:
        raise NotImplementedError

    def is_workspace_migrated(self, workspace: str, name: str) -> bool:
        raise NotImplementedError

    def mark_workspace_migrated(self, workspace: str, name: str, *, migrated_at: datetime | None = None) -> None:
        raise NotImplementedError


def best_effort_record(
    operation: str,
    action: Callable[[], _Result],
    /,
    **context: Any,
) -> _Result | None:
    """Run an optional artifact registration, logging a warning and returning None on failure.

    Parsing jobs register recording.transcript, slides.page_analysis and
    recording.page_analysis through `pending_outputs.register_outputs` because
    note Operations read their heads.
    """
    try:
        return action()
    except ArtifactWriteForbidden:
        raise
    except Exception:
        logger.warning(
            "artifact_registration_failed",
            extra={
                "event_domain": "artifacts",
                "event_action": operation,
                "event_outcome": "failure",
                "fields": {key: str(value) for key, value in context.items()},
            },
            exc_info=True,
        )
        return None


def _check_expected_head(head: Artifact | None, expected_id: str | None, expected_sha256: str | None) -> None:
    # Consecutive edits can change the content while keeping the head id.
    current_id = head.id if head else None
    current_sha256 = (head.content_ref or {}).get("sha256") if head else None
    if current_id != expected_id or current_sha256 != expected_sha256:
        raise ArtifactHeadChanged(head)


def require_unrestricted_write() -> None:
    context = current_write_context()
    if context is not None and context.staged_only:
        raise ArtifactWriteForbidden("This token can only write staged artifacts")


def _validate_status(status: str) -> None:
    if status not in STATUSES:
        raise ValueError(f"Unknown artifact status: {status!r}")
    if status != "staged":
        require_unrestricted_write()


def artifact_from_row(row: ArtifactRow) -> Artifact:
    return Artifact(
        id=row.id,
        workspace=row.workspace,
        kind=row.kind,
        key=row.key,
        version=row.version,
        content_ref=row.content_ref,
        schema_version=row.schema_version,
        status=row.status,
        validation_report=row.validation_report,
        producer=row.producer,
        input_lineage=row.input_lineage,
        params_hash=row.params_hash,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _decode_json(value: Any) -> Any:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value
    return value


def _parse_datetime(value: Any) -> datetime:
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return value.astimezone(UTC).replace(tzinfo=None)
        return value
    if isinstance(value, str):
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError:
            return _now()
        if parsed.tzinfo is not None:
            return parsed.astimezone(UTC).replace(tzinfo=None)
        return parsed
    return _now()


def _artifact_from_mapping(row: dict[str, Any]) -> Artifact:
    try:
        raw_lineage = _decode_json(row.get("input_lineage"))
        return Artifact(
            id=str(row["id"]),
            workspace=str(row["workspace"]),
            kind=str(row["kind"]),
            key=str(row["key"]),
            version=int(row["version"]),
            content_ref=_decode_json(row.get("content_ref")),
            schema_version=int(row["schema_version"]),
            status=str(row["status"]),
            validation_report=_decode_json(row.get("validation_report")),
            producer=str(row["producer"]) if row.get("producer") is not None else None,
            input_lineage=raw_lineage,
            params_hash=str(row["params_hash"]) if row.get("params_hash") is not None else None,
            created_at=_parse_datetime(row.get("created_at")),
            updated_at=_parse_datetime(row.get("updated_at")),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise ArtifactStoreError("Invalid artifact row") from exc


def op_record_from_row(row: OpRecordRow) -> OpRecord:
    return OpRecord(
        id=row.id,
        workspace=row.workspace,
        artifact_id=row.artifact_id,
        artifact_kind=row.artifact_kind,
        artifact_key=row.artifact_key,
        version_before=row.version_before,
        version_after=row.version_after,
        writer_type=row.writer_type,
        writer_id=row.writer_id,
        run_id=row.run_id,
        group_id=row.group_id,
        created_at=row.created_at,
    )


def _mark_lineage_cleaned(lineage: Any, cleaned_ids: set[str]) -> Any | None:
    """Return a copy of lineage with matching input references marked cleaned, or None if unchanged."""
    if isinstance(lineage, dict) and isinstance(lineage.get("inputs"), list):
        items: list[Any] = lineage["inputs"]
    elif isinstance(lineage, list):
        items = lineage
    else:
        return None
    changed = False
    new_items: list[Any] = []
    for item in items:
        if isinstance(item, dict) and item.get("artifact_id") in cleaned_ids and not item.get("cleaned"):
            copy = dict(item)
            copy["cleaned"] = True
            new_items.append(copy)
            changed = True
        else:
            new_items.append(item)
    if not changed:
        return None
    if isinstance(lineage, dict):
        result = dict(lineage)
        result["inputs"] = new_items
        return result
    return new_items


def _owned_workspace_filter(owner_username: str) -> tuple[str, str]:
    root = f"users/{owner_username}"
    escaped = root.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return root, escaped


# Only published versions represent changes the user saw in the note.
_AGENT_NOTE_WRITES_SQL = """
WITH ranked AS (
    SELECT id, workspace, group_id, writer_id, created_at, artifact_id, artifact_kind, artifact_key,
           ROW_NUMBER() OVER (PARTITION BY group_id ORDER BY created_at DESC, version_after DESC, id DESC) AS position
    FROM op_records
    WHERE workspace LIKE CAST(:prefix AS TEXT) ESCAPE '\\'
      AND artifact_kind = 'note.final' AND writer_id LIKE 'token:%' AND writer_type <> 'run'
      AND created_at > {cutoff}
      AND EXISTS (
          SELECT 1 FROM artifacts a WHERE a.id = op_records.artifact_id AND a.status IN ('accepted', 'superseded')
      )
), recent AS (
    SELECT * FROM ranked WHERE position = 1 ORDER BY created_at DESC, id DESC LIMIT 20
)
SELECT r.workspace, r.group_id, r.writer_id, r.created_at,
       h.artifact_id IS NOT NULL AS is_head
FROM recent r
LEFT JOIN artifact_heads h ON h.workspace = r.workspace AND h.kind = r.artifact_kind
    AND h.key = r.artifact_key AND h.artifact_id = r.artifact_id
ORDER BY r.created_at DESC, r.id DESC
""".strip()


_SQLITE_LOCKS: dict[str, threading.RLock] = {}
_SQLITE_LOCKS_GUARD = threading.Lock()


def _sqlite_workspace_lock(workspace: str) -> threading.RLock:
    with _SQLITE_LOCKS_GUARD:
        lock = _SQLITE_LOCKS.get(workspace)
        if lock is None:
            lock = threading.RLock()
            _SQLITE_LOCKS[workspace] = lock
        return lock


def _workspace_lock_key(workspace: str) -> str:
    return f"artifact-workspace:{workspace}"


class SqlArtifactStore(BaseArtifactStore):
    """SQLAlchemy artifact index backed by the ``artifacts`` + ``artifact_heads`` tables."""

    def _is_postgres(self, session: Session) -> bool:
        return session.get_bind().dialect.name == "postgresql"

    def _write_prepared_batch(
        self,
        workspace: str,
        prepared: Sequence[PreparedArtifact],
        *,
        op: OpContext | None = None,
        guard: _WriteGuard | None = None,
    ) -> list[Artifact]:
        items = list(prepared)
        if not items:
            return []
        for item in items:
            _validate_status(item.status)
        context = op or resolve_op_context(producer=None, writer_type=None, writer_id=None, run_id=None, group_id=None)
        use_lock = engine.dialect.name != "postgresql"
        lock = _sqlite_workspace_lock(workspace) if use_lock else None
        if lock is not None:
            lock.acquire()
        try:
            with Session(engine) as session:
                if self._is_postgres(session):
                    session.execute(
                        text("SELECT pg_advisory_xact_lock(hashtextextended(CAST(:lock_key AS TEXT), 0))"),
                        {"lock_key": _workspace_lock_key(workspace)},
                    )
                transaction = SqlTransaction(session)
                _check_reused_content(transaction, workspace, items)
                if guard is not None:
                    guard(transaction)
                now = _now()
                existing: dict[tuple[str, str], int] = {}
                for pair in dict.fromkeys((item.kind, item.key) for item in items):
                    kind, key = pair
                    latest = session.exec(
                        select(ArtifactRow.version)
                        .where(
                            ArtifactRow.workspace == workspace,
                            ArtifactRow.kind == kind,
                            ArtifactRow.key == key,
                        )
                        .order_by(col(ArtifactRow.version).desc())
                        .limit(1)
                    ).first()
                    existing[pair] = int(latest or 0)
                head_versions = dict(existing)
                if head_versions:
                    head_rows = session.exec(
                        select(ArtifactHeadRow).where(
                            ArtifactHeadRow.workspace == workspace,
                            col(ArtifactHeadRow.kind).in_(sorted({kind for kind, _key in head_versions})),
                            col(ArtifactHeadRow.key).in_(sorted({key for _kind, key in head_versions})),
                        )
                    ).all()
                    for current in head_rows:
                        pair = (current.kind, current.key)
                        if pair in head_versions:
                            head_versions[pair] = int(current.version)
                rows: list[ArtifactRow] = []
                op_rows: list[OpRecordRow] = []
                for item in items:
                    pair = (item.kind, item.key)
                    previous = existing.get(pair, 0)
                    version = previous + 1
                    existing[pair] = version
                    before = head_versions.get(pair, 0)
                    stamp = _naive_utc_timestamp(item.created_at) or now
                    row = ArtifactRow(
                        id=str(uuid4()),
                        workspace=workspace,
                        kind=item.kind,
                        key=item.key,
                        version=version,
                        content_ref=item.content_ref,
                        schema_version=item.schema_version,
                        status=item.status,
                        validation_report=item.validation_report,
                        producer=item.producer,
                        input_lineage=item.input_lineage,
                        params_hash=item.params_hash,
                        created_at=stamp,
                        updated_at=stamp,
                    )
                    rows.append(row)
                    session.add(row)
                    op_rows.append(
                        OpRecordRow(
                            id=str(uuid4()),
                            workspace=workspace,
                            artifact_id=row.id,
                            artifact_kind=item.kind,
                            artifact_key=item.key,
                            version_before=before or None,
                            version_after=version,
                            writer_type=context.writer_type,
                            writer_id=context.writer_id,
                            run_id=context.run_id,
                            group_id=context.group_id,
                            created_at=stamp,
                        )
                    )
                    if item.status == "accepted":
                        head_versions[pair] = version
                for op_row in op_rows:
                    session.add(op_row)
                session.flush()
                accepted_heads: dict[tuple[str, str], ArtifactRow] = {}
                for item, row in zip(items, rows, strict=True):
                    if item.status == "accepted":
                        accepted_heads[(item.kind, item.key)] = row
                for (kind, key), head_row in accepted_heads.items():
                    older = session.exec(
                        select(ArtifactRow).where(
                            ArtifactRow.workspace == workspace,
                            ArtifactRow.kind == kind,
                            ArtifactRow.key == key,
                            ArtifactRow.status == "accepted",
                            ArtifactRow.version < head_row.version,
                        )
                    ).all()
                    for row in older:
                        row.status = "superseded"
                        row.updated_at = now
                        session.add(row)
                    head = session.exec(
                        select(ArtifactHeadRow).where(
                            ArtifactHeadRow.workspace == workspace,
                            ArtifactHeadRow.kind == kind,
                            ArtifactHeadRow.key == key,
                        )
                    ).first()
                    if head is None:
                        session.add(
                            ArtifactHeadRow(
                                workspace=workspace,
                                kind=kind,
                                key=key,
                                artifact_id=head_row.id,
                                version=head_row.version,
                                updated_at=now,
                            )
                        )
                    else:
                        head.artifact_id = head_row.id
                        head.version = head_row.version
                        head.updated_at = now
                        session.add(head)
                artifacts = [artifact_from_row(row) for row in rows]
                session.commit()
                return artifacts
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not write artifacts for {workspace}") from exc
        finally:
            if lock is not None:
                lock.release()

    def head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        with Session(engine) as session:
            row = session.exec(
                select(ArtifactRow)
                .join(ArtifactHeadRow, col(ArtifactHeadRow.artifact_id) == col(ArtifactRow.id))
                .where(
                    ArtifactHeadRow.workspace == workspace,
                    ArtifactHeadRow.kind == kind,
                    ArtifactHeadRow.key == key,
                    ArtifactRow.workspace == workspace,
                )
            ).first()
            return artifact_from_row(row) if row is not None else None

    def get(self, workspace: str, kind: str, key: str, version: int | None = None) -> Artifact | None:
        if version is None:
            return self.head(workspace, kind, key)
        with Session(engine) as session:
            row = session.exec(
                select(ArtifactRow).where(
                    ArtifactRow.workspace == workspace,
                    ArtifactRow.kind == kind,
                    ArtifactRow.key == key,
                    ArtifactRow.version == version,
                )
            ).first()
            return artifact_from_row(row) if row is not None else None

    def history(self, workspace: str, kind: str, key: str) -> list[Artifact]:
        with Session(engine) as session:
            rows = session.exec(
                select(ArtifactRow)
                .where(
                    ArtifactRow.workspace == workspace,
                    ArtifactRow.kind == kind,
                    ArtifactRow.key == key,
                )
                .order_by(col(ArtifactRow.version))
            ).all()
            return [artifact_from_row(row) for row in rows]

    def history_page(
        self,
        workspace: str,
        kind: str,
        key: str,
        *,
        limit: int,
        offset: int,
        exclude_id: str | None = None,
    ) -> list[Artifact]:
        with Session(engine) as session:
            statement = select(ArtifactRow).where(
                ArtifactRow.workspace == workspace,
                ArtifactRow.kind == kind,
                ArtifactRow.key == key,
            )
            if exclude_id is not None:
                statement = statement.where(ArtifactRow.id != exclude_id)
            statement = statement.order_by(
                col(ArtifactRow.created_at).desc(), col(ArtifactRow.id).desc()
            ).offset(offset).limit(limit)
            rows = session.exec(statement).all()
            return [artifact_from_row(row) for row in rows]

    def _update_artifact_content(
        self,
        workspace: str,
        artifact_id: str,
        *,
        expected_kind: str,
        expected_key: str,
        content_ref: dict[str, Any],
        validation_report: dict[str, Any] | None,
        expected_writer_id: str | None = None,
    ) -> Artifact:
        use_lock = engine.dialect.name != "postgresql"
        lock = _sqlite_workspace_lock(workspace) if use_lock else None
        if lock is not None:
            lock.acquire()
        try:
            with Session(engine) as session:
                if self._is_postgres(session):
                    session.execute(
                        text("SELECT pg_advisory_xact_lock(hashtextextended(CAST(:lock_key AS TEXT), 0))"),
                        {"lock_key": _workspace_lock_key(workspace)},
                    )
                head = session.exec(
                    select(ArtifactHeadRow).where(
                        ArtifactHeadRow.workspace == workspace,
                        ArtifactHeadRow.kind == expected_kind,
                        ArtifactHeadRow.key == expected_key,
                    )
                ).first()
                if head is None or head.artifact_id != artifact_id:
                    raise ArtifactStoreError(f"Artifact {artifact_id} is no longer the current head")
                if expected_writer_id is not None:
                    latest_op = session.exec(
                        select(OpRecordRow)
                        .where(
                            OpRecordRow.workspace == workspace,
                            OpRecordRow.artifact_id == artifact_id,
                        )
                        .order_by(col(OpRecordRow.created_at).desc(), col(OpRecordRow.id).desc())
                        .limit(1)
                    ).first()
                    if latest_op is None or latest_op.writer_id != expected_writer_id:
                        raise ArtifactStoreError(f"Artifact {artifact_id} is not owned by the current writer")
                row = session.exec(
                    select(ArtifactRow).where(
                        ArtifactRow.workspace == workspace,
                        ArtifactRow.id == artifact_id,
                    )
                ).first()
                if row is None:
                    raise ArtifactStoreError(f"Artifact {artifact_id} not found in {workspace}")
                row.content_ref = content_ref
                if validation_report is not None:
                    row.validation_report = validation_report
                row.updated_at = _now()
                session.add(row)
                session.commit()
                session.refresh(row)
                return artifact_from_row(row)
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not update artifact {artifact_id} in {workspace}") from exc
        finally:
            if lock is not None:
                lock.release()

    def latest_artifact_writer(self, workspace: str, artifact_id: str) -> tuple[str, str] | None:
        with Session(engine) as session:
            row = session.exec(
                select(OpRecordRow)
                .where(
                    OpRecordRow.workspace == workspace,
                    OpRecordRow.artifact_id == artifact_id,
                )
                .order_by(col(OpRecordRow.created_at).desc(), col(OpRecordRow.id).desc())
                .limit(1)
            ).first()
            return (row.writer_type, row.writer_id) if row is not None else None

    def list_heads(
        self, workspace: str, *, kind: str | None = None, key: str | None = None
    ) -> list[Artifact]:
        with Session(engine) as session:
            statement = (
                select(ArtifactRow)
                .join(ArtifactHeadRow, col(ArtifactHeadRow.artifact_id) == col(ArtifactRow.id))
                .where(
                    ArtifactRow.workspace == workspace,
                    ArtifactHeadRow.workspace == workspace,
                )
                .order_by(col(ArtifactRow.kind), col(ArtifactRow.key))
            )
            if kind is not None:
                statement = statement.where(ArtifactRow.kind == kind)
            if key is not None:
                statement = statement.where(ArtifactRow.key == key)
            rows = session.exec(statement).all()
            return [artifact_from_row(row) for row in rows]

    @contextmanager
    def _locked_transaction(self, workspace: str) -> Iterator[SqlTransaction]:
        with self._locked_session(workspace) as session:
            yield SqlTransaction(session)

    @contextmanager
    def _locked_session(self, workspace: str) -> Iterator[Session]:
        lock = nullcontext() if engine.dialect.name == "postgresql" else _sqlite_workspace_lock(workspace)
        try:
            with lock, Session(engine) as session, session.begin():
                if self._is_postgres(session):
                    session.execute(
                        text("SELECT pg_advisory_xact_lock(hashtextextended(CAST(:lock_key AS TEXT), 0))"),
                        {"lock_key": _workspace_lock_key(workspace)},
                    )
                yield session
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not update artifact head in {workspace}") from exc

    @staticmethod
    def _artifact_row(session: Session, workspace: str, artifact_id: str) -> ArtifactRow:
        row = session.exec(
            select(ArtifactRow)
            .where(ArtifactRow.workspace == workspace, ArtifactRow.id == artifact_id)
            .with_for_update()
        ).first()
        if row is None:
            raise ArtifactStoreError(f"Artifact {artifact_id} not found in {workspace}")
        return row

    @staticmethod
    def _set_head(session: Session, row: ArtifactRow) -> None:
        session.merge(
            ArtifactHeadRow(
                workspace=row.workspace,
                kind=row.kind,
                key=row.key,
                artifact_id=row.id,
                version=row.version,
                updated_at=row.updated_at,
            )
        )

    def settle_staged(
        self,
        workspace: str,
        artifact_id: str,
        *,
        accept: bool,
        validation_report: dict[str, Any] | None,
        expected_head_id: str | None = None,
        expected_head_sha256: str | None = None,
    ) -> Artifact:
        with self._locked_session(workspace) as session:
            row = self._artifact_row(session, workspace, artifact_id)
            if row.status != "staged":
                raise ArtifactStoreError(f"Expected staged artifact {artifact_id}")
            now = _now()
            if accept:
                head = session.get(ArtifactHeadRow, (workspace, row.kind, row.key))
                previous = self._artifact_row(session, workspace, head.artifact_id) if head else None
                _check_expected_head(
                    artifact_from_row(previous) if previous else None, expected_head_id, expected_head_sha256
                )
                if previous is not None:
                    previous.status = "superseded"
                    previous.updated_at = now
            row.status = "accepted" if accept else "rejected"
            row.validation_report = validation_report
            row.updated_at = now
            if accept:
                self._set_head(session, row)
            return artifact_from_row(row)

    def revert_settled(
        self,
        workspace: str,
        artifact_id: str,
        *,
        previous_id: str | None,
        validation_report: dict[str, Any] | None = None,
    ) -> Artifact | None:
        with self._locked_session(workspace) as session:
            row = self._artifact_row(session, workspace, artifact_id)
            head = session.get(ArtifactHeadRow, (workspace, row.kind, row.key))
            if head is None or head.artifact_id != artifact_id:
                current = self._artifact_row(session, workspace, head.artifact_id) if head else None
                raise ArtifactHeadChanged(artifact_from_row(current) if current else None)
            row.status = "rejected"
            row.validation_report = validation_report
            row.updated_at = _now()
            if previous_id is None:
                session.delete(head)
                return None
            previous = self._artifact_row(session, workspace, previous_id)
            if (previous.kind, previous.key, previous.status) != (row.kind, row.key, "superseded"):
                raise ArtifactStoreError(f"Invalid previous head {previous_id}")
            previous.status = "accepted"
            previous.updated_at = row.updated_at
            self._set_head(session, previous)
            return artifact_from_row(previous)

    def supersede_head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        require_unrestricted_write()
        with self._locked_session(workspace) as session:
            head = session.get(ArtifactHeadRow, (workspace, kind, key))
            if head is None:
                return None
            row = session.get(ArtifactRow, head.artifact_id)
            if row is not None:
                row.status = "superseded"
                row.updated_at = _now()
            session.delete(head)
            return artifact_from_row(row) if row is not None else None

    def delete_workspaces(self, workspaces: Sequence[str]) -> int:
        require_unrestricted_write()
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return 0
        with Session(engine) as session:
            session.execute(
                delete(WorkspaceMigrationRow).where(col(WorkspaceMigrationRow.workspace).in_(targets))
            )
            session.execute(delete(OpRecordRow).where(col(OpRecordRow.workspace).in_(targets)))
            session.execute(delete(ArtifactHeadRow).where(col(ArtifactHeadRow.workspace).in_(targets)))
            result = session.execute(delete(ArtifactRow).where(col(ArtifactRow.workspace).in_(targets)))
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0)

    def get_checkpoint(self, checkpoint_id: str) -> OpRecord | None:
        with Session(engine) as session:
            row = session.get(OpRecordRow, checkpoint_id)
            return op_record_from_row(row) if row is not None else None

    def list_group_checkpoints(self, workspace: str, group_id: str) -> list[OpRecord]:
        with Session(engine) as session:
            rows = session.exec(
                select(OpRecordRow)
                .where(OpRecordRow.workspace == workspace, OpRecordRow.group_id == group_id)
                .order_by(col(OpRecordRow.created_at), col(OpRecordRow.id))
            ).all()
            return [op_record_from_row(row) for row in rows]

    def list_checkpoints_by_group(self, group_id: str) -> list[OpRecord]:
        with Session(engine) as session:
            rows = session.exec(
                select(OpRecordRow)
                .where(OpRecordRow.group_id == group_id)
                .order_by(col(OpRecordRow.created_at), col(OpRecordRow.id))
            ).all()
            return [op_record_from_row(row) for row in rows]

    def list_agent_note_writes(self, owner_username: str, after: datetime) -> list[AgentNoteWrite]:
        _, escaped = _owned_workspace_filter(owner_username)
        params = {"prefix": escaped + "/tasks/%", "cutoff": _naive_utc_timestamp(after)}
        with Session(engine) as session:
            statement = text(_AGENT_NOTE_WRITES_SQL.format(cutoff=":cutoff")).columns(created_at=DateTime())
            rows = session.execute(statement, params)
            return [AgentNoteWrite(**row) for row in rows.mappings()]

    def list_workspace_checkpoints(self, workspace: str) -> list[OpRecord]:
        with Session(engine) as session:
            rows = session.exec(
                select(OpRecordRow)
                .where(OpRecordRow.workspace == workspace)
                .order_by(col(OpRecordRow.created_at), col(OpRecordRow.id))
            ).all()
            return [op_record_from_row(row) for row in rows]

    def is_workspace_migrated(self, workspace: str, name: str) -> bool:
        with Session(engine) as session:
            row = session.get(WorkspaceMigrationRow, (workspace, name))
            return row is not None

    def mark_workspace_migrated(self, workspace: str, name: str, *, migrated_at: datetime | None = None) -> None:
        with Session(engine) as session:
            if session.get(WorkspaceMigrationRow, (workspace, name)) is None:
                session.add(
                    WorkspaceMigrationRow(
                        workspace=workspace,
                        name=name,
                        migrated_at=_naive_utc_timestamp(migrated_at) or _now(),
                    )
                )
                session.commit()

    def list_workspaces_for_owner(self, owner_username: str) -> list[str]:
        root, escaped = _owned_workspace_filter(owner_username)
        prefix = escaped + "/%"
        workspaces: set[str] = set()
        with Session(engine) as session:
            rows = session.exec(
                select(ArtifactRow.workspace).where(ArtifactRow.workspace == root).distinct()
            ).all()
            workspaces.update(str(value) for value in rows)
            rows = session.exec(
                select(ArtifactRow.workspace)
                .where(col(ArtifactRow.workspace).like(prefix, escape="\\"))
                .distinct()
            ).all()
            workspaces.update(str(value) for value in rows)
            rows = session.exec(
                select(OpRecordRow.workspace).where(OpRecordRow.workspace == root).distinct()
            ).all()
            workspaces.update(str(value) for value in rows)
            rows = session.exec(
                select(OpRecordRow.workspace)
                .where(col(OpRecordRow.workspace).like(prefix, escape="\\"))
                .distinct()
            ).all()
            workspaces.update(str(value) for value in rows)
        return sorted(workspaces)

    def list_artifacts(self, workspaces: Sequence[str]) -> list[Artifact]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return []
        with Session(engine) as session:
            rows = session.exec(
                select(ArtifactRow)
                .where(col(ArtifactRow.workspace).in_(targets))
                .order_by(col(ArtifactRow.created_at), col(ArtifactRow.version))
            ).all()
            return [artifact_from_row(row) for row in rows]

    def list_head_artifact_ids(self, workspaces: Sequence[str]) -> set[str]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return set()
        with Session(engine) as session:
            rows = session.exec(
                select(ArtifactHeadRow.artifact_id).where(col(ArtifactHeadRow.workspace).in_(targets))
            ).all()
            return {str(value) for value in rows}

    def list_op_records(self, workspaces: Sequence[str]) -> list[OpRecord]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return []
        with Session(engine) as session:
            rows = session.exec(
                select(OpRecordRow)
                .where(col(OpRecordRow.workspace).in_(targets))
                .order_by(col(OpRecordRow.created_at), col(OpRecordRow.id))
            ).all()
            return [op_record_from_row(row) for row in rows]

    def delete_artifacts(self, workspace: str, artifact_ids: Sequence[str]) -> int:
        require_unrestricted_write()
        targets = list(dict.fromkeys(artifact_ids))
        if not targets:
            return 0
        with Session(engine) as session:
            session.execute(
                delete(ArtifactHeadRow).where(
                    col(ArtifactHeadRow.workspace) == workspace,
                    col(ArtifactHeadRow.artifact_id).in_(targets),
                )
            )
            result = session.execute(
                delete(ArtifactRow).where(
                    col(ArtifactRow.workspace) == workspace, col(ArtifactRow.id).in_(targets)
                )
            )
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0)

    def delete_op_records(self, record_ids: Sequence[str]) -> int:
        targets = list(dict.fromkeys(record_ids))
        if not targets:
            return 0
        with Session(engine) as session:
            result = session.execute(delete(OpRecordRow).where(col(OpRecordRow.id).in_(targets)))
            session.commit()
            return int(getattr(result, "rowcount", 0) or 0)

    def clean_lineage_references(self, workspace: str, cleaned_ids: set[str]) -> int:
        if not cleaned_ids:
            return 0
        changed = 0
        with Session(engine) as session:
            rows = session.exec(select(ArtifactRow).where(ArtifactRow.workspace == workspace)).all()
            for row in rows:
                updated = _mark_lineage_cleaned(row.input_lineage, cleaned_ids)
                if updated is None:
                    continue
                # ``updated_at`` stays: on a superseded row it starts the retention period.
                row.input_lineage = updated
                session.add(row)
                changed += 1
            if changed:
                session.commit()
        return changed


_SQL_STORE: SqlArtifactStore | None = None


def get_artifact_store() -> BaseArtifactStore:
    """Return the artifact store for the active persistence backend."""
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        from app.persistence.artifacts import DataApiArtifactStore

        return DataApiArtifactStore()
    global _SQL_STORE
    if _SQL_STORE is None:
        _SQL_STORE = SqlArtifactStore()
    return _SQL_STORE


# ---- convenience wrappers operating on a task folder workspace ---------------


# Only the last reference to a path within each history can still identify
# today's file. Older unverified versions keep their newer-reference conflict.
_UNPINNED_SOURCES = """
    workspace = :workspace AND content_ref ->> 'type' = 'reference'
    AND content_ref ->> 'path' = :path
    AND COALESCE(content_ref ->> 'sha256', '') = ''
    AND NOT EXISTS (
        SELECT 1 FROM artifacts newer
        WHERE newer.workspace = artifacts.workspace AND newer.kind = artifacts.kind
          AND newer.key = artifacts.key AND newer.version > artifacts.version
          AND newer.content_ref ->> 'type' = 'reference' AND newer.content_ref ->> 'path' = :path
    )
"""


def pin_source_references(workspace: str, relative: str) -> None:
    """Record the current file hash on matching references before removal or overwrite."""
    params = {"workspace": workspace, "path": relative}

    def pin(transaction: Any, *, sqlite: bool = False) -> None:
        if not transaction.query(f"SELECT 1 FROM artifacts WHERE {_UNPINNED_SOURCES} LIMIT 1", params):
            return
        path = _reference_abs_path(workspace, {"path": relative})
        info = UniversalFileHandler.hash_file(path, allow_storage=True)
        if info is None:
            if UniversalFileHandler.get_file_info(path, strict=True) is None:
                return
            raise ArtifactStoreError("Could not hash the existing source file")
        require_unrestricted_write()
        sha256, size = info
        merge = "json_patch(content_ref, :patch)" if sqlite else "content_ref || CAST(:patch AS jsonb)"
        transaction.execute(
            f"UPDATE artifacts SET content_ref = {merge} WHERE {_UNPINNED_SOURCES} "
            "AND (content_ref ->> 'size' IS NULL "
            "OR CAST(content_ref ->> 'size' AS BIGINT) = CAST(:size AS BIGINT))",
            {**params, "patch": json.dumps({"sha256": sha256}), "size": size},
        )

    try:
        if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
            from app.persistence.artifacts import _database

            with _database().transaction() as transaction:
                pin(transaction)
        else:
            with engine.begin() as connection:
                pin(SqlTransaction(connection), sqlite=engine.dialect.name == "sqlite")
    except Exception as exc:
        raise StorageWriteError("Could not preserve the source version") from exc


def record_text_artifact(
    task_folder: str,
    kind: str,
    key: str,
    content: str,
    **kwargs: Any,
) -> Artifact:
    workspace = workspace_for_task_folder(task_folder)
    os.makedirs(workspace_root(workspace), exist_ok=True)
    return get_artifact_store().put_text(workspace, kind, key, content, **kwargs)


def record_json_artifact(
    task_folder: str,
    kind: str,
    key: str,
    payload: Any,
    **kwargs: Any,
) -> Artifact:
    workspace = workspace_for_task_folder(task_folder)
    os.makedirs(workspace_root(workspace), exist_ok=True)
    return get_artifact_store().put_json(workspace, kind, key, payload, **kwargs)


def record_bytes_artifact(
    task_folder: str,
    kind: str,
    key: str,
    data: bytes,
    **kwargs: Any,
) -> Artifact:
    workspace = workspace_for_task_folder(task_folder)
    os.makedirs(workspace_root(workspace), exist_ok=True)
    return get_artifact_store().put_bytes(workspace, kind, key, data, **kwargs)


def record_bytes_artifacts(
    task_folder: str,
    entries: Sequence[BytesArtifact],
    **kwargs: Any,
) -> list[Artifact]:
    workspace = workspace_for_task_folder(task_folder)
    os.makedirs(workspace_root(workspace), exist_ok=True)
    return get_artifact_store().put_bytes_batch(workspace, entries, **kwargs)


def record_reference_artifact(
    task_folder: str,
    kind: str,
    key: str,
    path: str,
    **kwargs: Any,
) -> Artifact:
    workspace = workspace_for_task_folder(task_folder)
    return get_artifact_store().put_references(
        workspace,
        [ReferenceArtifact(kind=kind, key=key, path=path, **kwargs)],
    )[0]


def record_reference_artifacts(
    task_folder: str,
    entries: Sequence[ReferenceArtifact],
) -> list[Artifact]:
    workspace = workspace_for_task_folder(task_folder)
    return get_artifact_store().put_references(workspace, entries)


def record_file_artifact(
    task_folder: str,
    kind: str,
    key: str,
    file_path: str,
    *,
    binary: bool = True,
    media_type: str | None = None,
    **kwargs: Any,
) -> Artifact:
    if binary:
        data = UniversalFileHandler.read_bytes(file_path, local_first=True)
        if data is None:
            raise ArtifactStoreError(f"Could not read file for artifact: {file_path}")
        return record_bytes_artifact(
            task_folder,
            kind,
            key,
            data,
            media_type=media_type or _guess_media_type(file_path),
            **kwargs,
        )
    text = UniversalFileHandler.read_file(file_path)
    if text is None:
        raise ArtifactStoreError(f"Could not read file for artifact: {file_path}")
    return record_text_artifact(
        task_folder,
        kind,
        key,
        text,
        media_type=media_type or _guess_media_type(file_path),
        **kwargs,
    )


def _guess_media_type(path: str) -> str:
    extension = os.path.splitext(path)[1].lower()
    return {
        ".json": "application/json; charset=utf-8",
        ".md": "text/markdown; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".txt": "text/plain; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".mp4": "video/mp4",
        ".mov": "video/quicktime",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".pdf": "application/pdf",
    }.get(extension, "application/octet-stream")


def record_json_artifacts(
    task_folder: str,
    entries: Sequence[_JsonEntry],
    **kwargs: Any,
) -> list[Artifact]:
    """Write (kind, key, payload) entries together. A fourth field overrides the batch input lineage."""
    workspace = workspace_for_task_folder(task_folder)
    os.makedirs(workspace_root(workspace), exist_ok=True)
    return get_artifact_store().put_json_batch(workspace, entries, **kwargs)


def supersede_artifact_head(task_folder: str, kind: str, key: str) -> Artifact | None:
    """Retire the current head of one artifact without writing a new version."""
    return get_artifact_store().supersede_head(workspace_for_task_folder(task_folder), kind, key)


def restore_artifact_head(task_folder: str, previous: Artifact) -> Artifact:
    """Append a new head version with ``previous``'s content and input lineage."""
    store = get_artifact_store()
    workspace = workspace_for_task_folder(task_folder)
    content = store.read_text(previous)
    if content is None:
        raise ArtifactStoreError(
            f"Could not read {previous.kind}/{previous.key} v{previous.version} to restore"
        )
    content_ref = previous.content_ref or {}
    metadata = content_ref.get("metadata")
    return store.put_text(
        workspace,
        previous.kind,
        previous.key,
        content,
        media_type=str(content_ref.get("media_type") or "text/plain; charset=utf-8"),
        schema_version=previous.schema_version,
        input_lineage=previous.input_lineage,
        producer=previous.producer,
        params_hash=previous.params_hash,
        validation_report=without_kept_aside(previous.validation_report),
        metadata=metadata if isinstance(metadata, dict) else None,
    )


def delete_artifact_workspaces(workspaces: Sequence[str]) -> int:
    """Delete artifact index rows for exact workspace ids (used by note and paper deletion)."""
    return get_artifact_store().delete_workspaces(workspaces)


def _delete_artifact_kind_files(workspace: str, kind: str, key: str | None = None) -> None:
    """Strictly delete the structured content directory of one kind or key."""
    from app.shared.storage_utils import use_object_storage

    dir_path = os.path.join(workspace_root(workspace), ARTIFACTS_DIR, "structured", _safe_segment(kind))
    if key is not None:
        segment = _safe_segment(key)
        if segment == ".":
            raise ArtifactStoreError("Artifact key must identify a directory within its kind")
        dir_path = os.path.join(dir_path, segment)
    if use_object_storage():
        key_prefix = UniversalFileHandler._get_s3_key_from_path(dir_path)
        if key_prefix:
            prefix = key_prefix.rstrip("/") + "/"
            storage = UniversalFileHandler._get_s3_service()
            try:
                entries = storage.list_files_strict(prefix=prefix)
            except Exception as exc:
                raise ArtifactStoreError(f"Could not list artifact content for {kind}") from exc
            for entry in entries:
                object_key = str(entry.get("name") or "")
                if not object_key.startswith(prefix):
                    continue
                if not storage.delete_file(object_key, missing_ok=True):
                    raise ArtifactStoreError(f"Could not delete artifact content {object_key}")
    try:
        shutil.rmtree(dir_path)
    except FileNotFoundError:
        pass


def purge_artifact_kind(workspace: str, kind: str, key: str | None = None) -> None:
    """Permanently delete every version of one kind or key in a workspace.

    Files go first so a failure leaves the index rows in place for a retry.
    """
    require_unrestricted_write()
    _delete_artifact_kind_files(workspace, kind, key)
    store = get_artifact_store()
    artifacts = store.list_artifacts([workspace]) if key is None else store.history(workspace, kind, key)
    artifact_ids = sorted({artifact.id for artifact in artifacts if artifact.kind == kind})
    if artifact_ids:
        store.delete_artifacts(workspace, artifact_ids)
        store.clean_lineage_references(workspace, set(artifact_ids))
    record_ids = [
        record.id
        for record in store.list_op_records([workspace])
        if record.artifact_kind == kind and (key is None or record.artifact_key == key)
    ]
    if record_ids:
        store.delete_op_records(record_ids)
    if key is None and not store.list_artifacts([workspace]):
        store.delete_workspaces([workspace])


def read_json_artifact(
    task_folder: str,
    kind: str,
    key: str,
    *,
    version: int | None = None,
    migrate: bool = True,
) -> tuple[Artifact, Any] | None:
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    artifact = store.get(workspace, kind, key, version)
    if artifact is None:
        return None
    payload = store.read_json(artifact, migrate=migrate)
    if version is None and artifact.schema_version < current_schema_version(kind):
        artifact = store.head(workspace, kind, key) or artifact
    return artifact, payload


def read_text_artifact(
    task_folder: str,
    kind: str,
    key: str,
    *,
    version: int | None = None,
) -> tuple[Artifact, str] | None:
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    artifact = store.get(workspace, kind, key, version)
    if artifact is None:
        return None
    content = store.read_text(artifact)
    if content is None:
        return None
    return artifact, content


def read_bytes_artifact(
    task_folder: str,
    kind: str,
    key: str,
    *,
    version: int | None = None,
) -> tuple[Artifact, bytes] | None:
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    artifact = store.get(workspace, kind, key, version)
    if artifact is None:
        return None
    content = store.read_bytes(artifact)
    if content is None:
        return None
    return artifact, content


def input_lineage_of(*artifacts: Artifact | None) -> dict[str, Any]:
    return {"inputs": [artifact_ref(artifact) for artifact in artifacts if artifact is not None]}


def _lineage_inputs(lineage: dict[str, Any] | list[Any] | None) -> list[Any]:
    if isinstance(lineage, dict):
        inputs = lineage.get("inputs")
        return inputs if isinstance(inputs, list) else []
    if isinstance(lineage, list):
        return lineage
    return []


def _head_matches_ref(
    store: BaseArtifactStore,
    workspace: str,
    head: Artifact,
    ref: dict[str, Any],
) -> bool:
    """Match a recorded input against a head or any version it migrated from."""
    if head.id == ref.get("artifact_id"):
        return True
    ref_sha256 = ref.get("sha256")
    version = ref.get("version")
    if not ref_sha256 and isinstance(version, int):
        # References recorded without a content hash still name the version that holds it.
        recorded = store.get(workspace, head.kind, head.key, version)
        ref_sha256 = (recorded.content_ref or {}).get("sha256") if recorded is not None else None
    current: Artifact | None = head
    while current is not None:
        if current.id == ref.get("artifact_id"):
            return True
        if ref_sha256 and (current.content_ref or {}).get("sha256") == ref_sha256:
            return True
        lineage = current.input_lineage
        if not isinstance(lineage, dict) or "migration" not in lineage:
            return False
        origin = next((item for item in _lineage_inputs(lineage) if isinstance(item, dict)), None)
        if origin is None:
            return False
        version = origin.get("version")
        if not isinstance(version, int) or version >= current.version:
            return False
        current = store.get(workspace, str(origin.get("kind")), str(origin.get("key")), version)
    return False


def _head_is_stale(
    store: BaseArtifactStore,
    workspace: str,
    heads: dict[tuple[str, str], Artifact],
    head: Artifact,
) -> bool:
    for ref in _lineage_inputs(head.input_lineage):
        if not isinstance(ref, dict):
            continue
        ref_kind = str(ref.get("kind"))
        ref_key = str(ref.get("key"))
        ref_workspace = ref.get("workspace") or workspace
        if ref_workspace == workspace and ref_kind == head.kind and ref_key == head.key:
            version = ref.get("version")
            if not isinstance(version, int) or version >= head.version:
                continue
            previous = store.get(workspace, head.kind, head.key, version)
            if previous is not None and _head_is_stale(store, workspace, heads, previous):
                return True
            continue
        current = (
            heads.get((ref_kind, ref_key))
            if ref_workspace == workspace
            else store.head(ref_workspace, ref_kind, ref_key)
        )
        if current is None:
            return True
        if not _head_matches_ref(store, ref_workspace, current, ref):
            return True
    return False


def stale_artifacts(task_folder: str, *kinds: str) -> set[tuple[str, str]]:
    """Return ``(kind, key)`` heads whose recorded inputs no longer match the current heads."""
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    heads = {(head.kind, head.key): head for head in store.list_heads(workspace)}
    wanted = set(kinds)
    return {
        pair
        for pair, head in heads.items()
        if (not wanted or head.kind in wanted) and _head_is_stale(store, workspace, heads, head)
    }


def head_inputs(task_folder: str, *specs: tuple[str, str]) -> dict[str, Any]:
    """Build input lineage from current heads of ``(kind, key)`` pairs.

    A key of ``"*"`` selects every current head of that kind.
    """
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    inputs: list[dict[str, Any]] = []
    for kind, key in specs:
        if key == "*":
            inputs.extend(artifact_ref(head) for head in store.list_heads(workspace, kind=kind))
        else:
            head = store.head(workspace, kind, key)
            if head is not None:
                inputs.append(artifact_ref(head))
    return {"inputs": inputs}
