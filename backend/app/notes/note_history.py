"""Note version history backed by ``note.final`` artifact versions and OpRecords.

Existing ``note_history/`` snapshot files are migrated once per workspace into
superseded ``note.final`` versions (each with its OpRecord checkpoint) and the
legacy files are removed. New history entries come from the unified artifact
store, so the kernel retention policy handles them without a separate snapshot
mechanism.
"""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.kernel.artifacts import (
    Artifact,
    _artifact_abs_path,
    get_artifact_store,
    record_text_artifact,
    workspace_for_task_folder,
)
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler

logger = get_logger(__name__)

LEGACY_HISTORY_DIR = "note_history"
MIGRATION_NAME = "note_history_to_checkpoints"
_TIMESTAMP = r"\d{8}T\d{6}(?:\.\d+)?Z"
_NEW_SNAPSHOT = re.compile(rf"^(?P<ts>{_TIMESTAMP})~(?P<source>[a-z]+)~(?P<file>[^/\\]+)$")
_LEGACY_SNAPSHOT = re.compile(rf"^(?P<ts>{_TIMESTAMP})-(?P<file>[^/\\]+)$")
# A legacy snapshot name fits its timestamp, source and note name within this byte budget.
_LEGACY_NAME_BYTES = 240


@dataclass(frozen=True)
class Snapshot:
    id: str
    created_at: datetime
    source: str
    note_file: str
    size: int


@dataclass(frozen=True)
class SnapshotContent:
    id: str
    created_at: datetime
    source: str
    note_file: str
    size: int
    content: str
    input_lineage: dict[str, Any] | list[Any] | None = None
    acceptance: dict[str, Any] | None = None


@dataclass(frozen=True)
class LegacySnapshot:
    filename: str
    created_at: datetime
    source: str
    note_file: str


def _parse_timestamp(value: str) -> datetime | None:
    for pattern in ("%Y%m%dT%H%M%S.%fZ", "%Y%m%dT%H%M%SZ"):
        try:
            return datetime.strptime(value, pattern).replace(tzinfo=UTC)
        except ValueError:
            continue
    return None


def parse_legacy_snapshot(filename: str) -> LegacySnapshot | None:
    if "/" in filename or "\\" in filename or ".." in filename:
        return None
    match = _NEW_SNAPSHOT.match(filename)
    if match:
        created_at = _parse_timestamp(match.group("ts"))
        if created_at is None:
            return None
        return LegacySnapshot(filename, created_at, match.group("source"), match.group("file"))
    legacy = _LEGACY_SNAPSHOT.match(filename)
    if not legacy:
        return None
    created_at = _parse_timestamp(legacy.group("ts"))
    if created_at is None:
        return None
    return LegacySnapshot(filename, created_at, "enrichment", legacy.group("file"))


def fit_legacy_note_file(note_file: str, prefix_bytes: int) -> str:
    """The note name as a legacy snapshot with a ``prefix_bytes`` long prefix spelled it."""
    remaining = _LEGACY_NAME_BYTES - prefix_bytes
    if remaining <= 0:
        return "note"
    encoded = note_file.encode("utf-8")
    if len(encoded) <= remaining:
        return note_file
    stem, extension = os.path.splitext(note_file)
    extension_bytes = extension.encode("utf-8")
    if len(extension_bytes) >= remaining:
        return encoded[:remaining].decode("utf-8", errors="ignore") or "note"
    body = stem.encode("utf-8")[: remaining - len(extension_bytes)]
    return body.decode("utf-8", errors="ignore").rstrip(" .") + extension


def _note_content_type(file_name: str) -> str:
    if file_name.lower().endswith(".html"):
        return "text/html; charset=utf-8"
    return "text/markdown; charset=utf-8"


def _is_note_body(artifact: Artifact) -> bool:
    return artifact.status in ("accepted", "superseded")


def migrate_legacy_note_history(task_folder: str) -> int:
    """One-time move of legacy ``note_history/`` files into artifact versions and OpRecords.

    The workspace migration marker is written only after every snapshot has an artifact
    version and the legacy files are removed, so a failed or interrupted run retries on
    the next access. A version is identified by its content sha256 and note file name:
    the name is the record of what the note was called, which legacy Chat keys rely on.
    """
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    if store.is_workspace_migrated(workspace, MIGRATION_NAME):
        return 0
    history_dir = os.path.join(task_folder, LEGACY_HISTORY_DIR)
    legacy: list[LegacySnapshot] = []
    try:
        names = UniversalFileHandler.list_tree(history_dir)
    except Exception as exc:
        raise StorageReadError("Could not list legacy note snapshots; try again later") from exc
    for relative in names:
        parsed = parse_legacy_snapshot(str(relative))
        if parsed is not None:
            legacy.append(parsed)
    legacy.sort(key=lambda item: (item.created_at, item.filename))
    if not legacy:
        _remove_empty_history_dir(history_dir)
        store.mark_workspace_migrated(workspace, MIGRATION_NAME)
        return 0

    recorded: set[tuple[str, str]] = set()
    for artifact in store.history(workspace, "note.final", "note"):
        if not _is_note_body(artifact) or artifact.kept_aside:
            continue
        sha = (artifact.content_ref or {}).get("sha256")
        if isinstance(sha, str):
            recorded.add((sha, _note_file_of(artifact)))

    migrated = 0
    migrated_paths: list[str] = []
    for snapshot in legacy:
        abs_path = os.path.join(history_dir, snapshot.filename)
        raw = UniversalFileHandler.read_bytes(abs_path, strict=True)
        if raw is None:
            raise StorageReadError(f"Could not read legacy note snapshot {snapshot.filename}")
        content = raw.decode("utf-8")
        sha = hashlib.sha256(raw).hexdigest()
        if (sha, snapshot.note_file) not in recorded:
            record_text_artifact(
                task_folder,
                "note.final",
                "note",
                content,
                media_type=_note_content_type(snapshot.note_file),
                status="superseded",
                producer=f"user:{snapshot.source}",
                input_lineage={"inputs": []},
                validation_report={
                    "file_name": snapshot.note_file,
                    "migrated_from": f"{LEGACY_HISTORY_DIR}/{snapshot.filename}",
                },
                writer_type="user",
                writer_id=f"user:{snapshot.source}",
                created_at=snapshot.created_at,
            )
            recorded.add((sha, snapshot.note_file))
            migrated += 1
        migrated_paths.append(abs_path)

    removal_failures: list[str] = []
    for abs_path in migrated_paths:
        try:
            removed = UniversalFileHandler.remove(abs_path)
        except Exception as exc:
            removal_failures.append(f"{os.path.basename(abs_path)}: {type(exc).__name__}: {exc}")
            continue
        if not removed:
            removal_failures.append(f"{os.path.basename(abs_path)}: removal returned false")
    if removal_failures:
        raise RuntimeError(
            f"Could not remove {len(removal_failures)} legacy note snapshot file(s): "
            + "; ".join(removal_failures[:5])
        )
    _remove_empty_history_dir(history_dir)
    store.mark_workspace_migrated(workspace, MIGRATION_NAME)
    logger.info(
        "Migrated note history snapshots to artifact checkpoints",
        extra={
            "event_domain": "notes",
            "event_action": "migrate_note_history",
            "event_outcome": "success",
            "fields": {"workspace": workspace, "migrated": migrated},
        },
    )
    return migrated


def _remove_empty_history_dir(history_dir: str) -> None:
    if not os.path.isdir(history_dir):
        return
    try:
        os.rmdir(history_dir)
    except OSError:
        pass


def _source_of(artifact: Artifact) -> str:
    producer = artifact.producer or ""
    if producer.startswith("user:"):
        return producer.split(":", 1)[1]
    if producer in ("legacy", "user", ""):
        return "import"
    if producer.startswith(("undo:", "rewind:")):
        return "restore"
    if producer == "operation:artifact.submit":
        return "agent"
    return producer


def _created_at(artifact: Artifact) -> datetime:
    created = artifact.created_at
    if created.tzinfo is None:
        return created.replace(tzinfo=UTC)
    return created.astimezone(UTC)


def _note_file_of(artifact: Artifact) -> str:
    report = artifact.validation_report if isinstance(artifact.validation_report, dict) else {}
    value = report.get("file_name")
    return str(value) if isinstance(value, str) and value else "note.md"


def _size_of(artifact: Artifact) -> int:
    size = (artifact.content_ref or {}).get("size")
    return int(size) if isinstance(size, int) and size >= 0 else 0


def _to_snapshot(artifact: Artifact) -> Snapshot:
    return Snapshot(
        id=artifact.id,
        created_at=_created_at(artifact),
        source=_source_of(artifact),
        note_file=_note_file_of(artifact),
        size=_size_of(artifact),
    )


def list_versions(
    task_folder: str,
    *,
    current_file: str,
    limit: int = 50,
    offset: int = 0,
) -> list[Snapshot]:
    """One page of non-head ``note.final`` versions for ``current_file``'s extension, newest first."""
    if limit <= 0 or offset < 0:
        return []
    migrate_legacy_note_history(task_folder)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, "note.final", "note")
    head_id = head.id if head is not None else None
    extension = os.path.splitext(current_file)[1].lower()
    versions: list[Snapshot] = []
    skip = offset
    fetch_offset = 0
    while len(versions) < limit:
        page = store.history_page(
            workspace,
            "note.final",
            "note",
            limit=limit,
            offset=fetch_offset,
            exclude_id=head_id,
        )
        if not page:
            break
        fetch_offset += len(page)
        for artifact in page:
            if not _is_note_body(artifact):
                continue
            if os.path.splitext(_note_file_of(artifact))[1].lower() != extension:
                continue
            if skip > 0:
                skip -= 1
                continue
            versions.append(_to_snapshot(artifact))
            if len(versions) >= limit:
                break
        if len(page) < limit:
            break
    return versions


_HISTORY_PAGE = 50


def file_unchanged_since(path: str, when: datetime) -> bool:
    info = UniversalFileHandler.get_file_info(path, strict=True)
    modified: float | None = info.get("modified_at") if info else None
    if modified is None:
        return False
    # Object storage can report any write within a second at the start of that second.
    if modified % 1 == 0:
        modified += 1
    return modified <= when.timestamp()


def text_at(task_folder: str, *, current_file: str, when: datetime) -> str | None:
    """Return the latest effective same-format body at the cutoff if its version still represents that time."""
    migrate_legacy_note_history(task_folder)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    extension = os.path.splitext(current_file)[1].lower()
    cutoff = when.replace(tzinfo=UTC) if when.tzinfo is None else when.astimezone(UTC)
    offset = 0
    while True:
        page = store.history_page(
            workspace, "note.final", "note", limit=_HISTORY_PAGE, offset=offset
        )
        if not page:
            return None
        for artifact in page:
            if not _is_note_body(artifact) or artifact.kept_aside or _created_at(artifact) > cutoff:
                continue
            if os.path.splitext(_note_file_of(artifact))[1].lower() != extension:
                continue
            if not artifact.content_ref:
                return None
            if artifact.producer == "user:edit":
                path = _artifact_abs_path(artifact.workspace, artifact.content_ref)
                if not file_unchanged_since(path, cutoff):
                    return None
            return store.read_text(artifact, strict=True)
        if len(page) < _HISTORY_PAGE:
            return None
        offset += len(page)


def read_version(task_folder: str, version_id: str) -> SnapshotContent | None:
    if not version_id or ".." in version_id or "/" in version_id or "\\" in version_id or "\x00" in version_id:
        return None
    migrate_legacy_note_history(task_folder)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    artifact = next(
        (item for item in store.history(workspace, "note.final", "note") if item.id == version_id),
        None,
    )
    if artifact is None or not _is_note_body(artifact):
        return None
    content = store.read_text(artifact)
    if content is None:
        return None
    return SnapshotContent(
        id=artifact.id,
        created_at=_created_at(artifact),
        source=_source_of(artifact),
        note_file=_note_file_of(artifact),
        size=len(content.encode("utf-8")),
        content=content,
        input_lineage=artifact.input_lineage,
        acceptance=artifact.failed_acceptance,
    )
