"""User data export: collect the account's data across both persistence backends and archive it.

The archive is generated asynchronously by an `account_export` task dispatched through the
runtime task facade. Collection reads the user's database rows and every file in the user's
storage namespace (object storage and/or local data root), writes a ZIP with `manifest.json`,
note Markdown, original files and JSON data, and stores it under the owner's `exports/` directory.
The download link is a one-time, time-limited capability token whose hash is stored on the export
row; consuming it marks the export downloaded.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import tempfile
import threading
import time
import zipfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any
from uuid import uuid4

from sqlalchemy import text

from app.auth.account_data_scope import (
    ACCOUNT_DATA_SCOPE,
    ACCOUNT_EXPORT_MANIFEST_VERSION,
    ScopeQuery,
    local_storage_roots,
    object_storage_mappings,
    object_storage_prefixes,
    redacted_fields_for,
    sections_for_manifest,
)
from app.auth.account_deletion import account_lifecycle_lock, get_lifecycle_store, lifecycle_issuer
from app.auth.account_store import Account, AccountExportRecord, AccountStore
from app.core.config import settings
from app.core.db import engine
from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_account_export
from app.document_parsing.helpers import get_username_by_clerk_id
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.kernel import plugin_documents
from app.kernel.retention import RETENTION_DAYS
from app.notes.note_helpers import NOTE_EXTENSIONS
from app.persistence.data_api import DataApiResponseTooLargeError
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler, get_data_dir
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import validate_username

logger = get_logger(__name__)

IN_FLIGHT_WINDOW = timedelta(minutes=20)
EXPORT_RETENTION_DAYS = RETENTION_DAYS
DOWNLOAD_LINK_TTL_SECONDS = 15 * 60
EXPORT_DOWNLOAD_URL_TTL_SECONDS = 60
EXPORT_PROGRESS_HEARTBEAT_SECONDS = 60
QUERY_PAGE_ROWS = 200
STREAM_CHUNK_SIZE = 1024 * 1024
MAX_EXPORT_SOURCE_BYTES = int(1.5 * 1024 * 1024 * 1024)
EXPORT_GENERIC_ERROR_MESSAGE = "Account data export failed. Please try again."
EXPORT_TOO_LARGE_MESSAGE = "Your account data is too large to export (limit 1.5 GiB)."
EXPORT_FAILED_ERROR_CODE = "export_failed"
EXPORT_TOO_LARGE_ERROR_CODE = "export_too_large"
_START_LOCKS: dict[str, threading.Lock] = {}
_START_LOCKS_GUARD = threading.Lock()
_RUNNING = (TaskStatus.PENDING, TaskStatus.PROCESSING)
_EXCLUDED_NAMES = frozenset({".note_version"})


class DispatchError(RuntimeError):
    """The export worker could not be started; the task was marked failed."""


class ExportGoneError(RuntimeError):
    """The export or its download link has expired or was already downloaded."""


class ExportTokenInvalidError(ValueError):
    """The presented download token does not match the active link."""


class ExportTooLargeError(RuntimeError):
    """The account's source files exceed the export size limit."""


@dataclass(frozen=True, slots=True)
class StartedExport:
    task_id: str
    status: str
    existing: bool


@dataclass(frozen=True, slots=True)
class StoredEntry:
    logical: str
    location: str
    source: str  # "s3" | "local"
    size: int


@dataclass(frozen=True, slots=True)
class BuiltExport:
    path: str
    size_bytes: int
    manifest: dict[str, Any]
    counts: dict[str, int]


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _iso_z(value: datetime | None) -> str | None:
    return value.isoformat() + "Z" if value is not None else None


def _is_data_api() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


class _SqlTransaction:
    def __init__(self, connection: Any) -> None:
        self._connection = connection

    def query(self, sql: str, parameters: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        return [dict(row) for row in self._connection.execute(text(sql), parameters or {}).mappings()]

    def execute(self, sql: str, parameters: dict[str, Any] | None = None) -> int:
        return self._connection.execute(text(sql), parameters or {}).rowcount


@contextmanager
def _db_transaction() -> Iterator[Any]:
    if _is_data_api():
        from app.persistence.task_jobs import _database

        with _database().transaction() as transaction:
            yield transaction
        return
    with engine.begin() as connection:
        yield _SqlTransaction(connection)


def _json_default(value: Any) -> Any:
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", errors="replace")
    if isinstance(value, set):
        return sorted(value)
    raise TypeError(f"Unsupported export value: {type(value).__name__}")


def _decode_row(query: ScopeQuery, row: dict[str, Any]) -> dict[str, Any]:
    decoded = dict(row)
    for field in query.json_fields:
        value = decoded.get(field)
        if isinstance(value, str) and value.strip():
            try:
                decoded[field] = json.loads(value)
            except json.JSONDecodeError:
                pass
    return decoded


def _scope_parameters(query: ScopeQuery, account: Account) -> dict[str, Any]:
    parameters: dict[str, Any] = {"subject": account.subject}
    if ":issuer" in query.where or ":issuer" in query.data_api_sql:
        parameters["issuer"] = account.issuer
    if ":user_workspace" in query.where or ":user_workspace" in query.data_api_sql:
        parameters["user_workspace"] = f"users/{account.storage_owner_key}"
        parameters["legacy_workspace"] = account.storage_owner_key
    return parameters


def _paged_rows(
    transaction: Any,
    query: ScopeQuery,
    parameters: dict[str, Any],
    *,
    data_api: bool,
    heartbeat: Callable[[], None] | None = None,
) -> list[dict[str, Any]]:
    """Read one scope query; Data API responses page down when they exceed the response limit."""
    if not data_api:
        sql = f"SELECT * FROM {query.table} WHERE {query.where} ORDER BY {query.order_by}"
        result = transaction.query(sql, parameters)
        if heartbeat is not None:
            heartbeat()
        return result
    base_sql = query.data_api_sql or f"SELECT * FROM {query.table} WHERE {query.where}"
    order_by = query.data_api_order_by or query.order_by
    page_size = QUERY_PAGE_ROWS
    offset = 0
    rows: list[dict[str, Any]] = []
    while True:
        try:
            page = transaction.query(
                f"{base_sql} ORDER BY {order_by} LIMIT :limit OFFSET :offset",
                {**parameters, "limit": page_size, "offset": offset},
            )
        except DataApiResponseTooLargeError:
            if page_size <= 1:
                raise
            page_size = max(1, page_size // 2)
            continue
        if heartbeat is not None:
            heartbeat()
        rows.extend(page)
        offset += len(page)
        if len(page) < page_size:
            break
    return rows


def _remember_provider_secret(value: Any, secrets_to_scrub: set[str]) -> None:
    """Scrub long non-whitespace keys from exported files without replacing ordinary words."""
    if not isinstance(value, str):
        return
    stripped = value.strip()
    if len(stripped) >= 8 and value == stripped:
        secrets_to_scrub.add(value)


def collect_database_data(
    account: Account,
    *,
    heartbeat: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Read every exported database row for the account from the scope registry."""
    documents: dict[str, Any] = {"account.json": account_document(account)}
    row_counts: dict[str, int] = {}
    secrets_to_scrub: set[str] = set()
    data_api = _is_data_api()

    for section in ACCOUNT_DATA_SCOPE:
        for query in section.export_queries:
            parameters = _scope_parameters(query, account)
            with _db_transaction() as transaction:
                raw_rows = _paged_rows(
                    transaction,
                    query,
                    parameters,
                    data_api=data_api,
                    heartbeat=heartbeat,
                )
            if heartbeat is not None:
                heartbeat()
            rows = [_decode_row(query, row) for row in raw_rows]
            if section.key == "providers":
                for field in redacted_fields_for(section.key):
                    for row in rows:
                        if field not in row:
                            continue
                        value = row.get(field)
                        if isinstance(value, str) and value:
                            _remember_provider_secret(value, secrets_to_scrub)
                            row[field] = "[redacted]"
                        else:
                            row[field] = ""
            if query.field:
                document = documents.setdefault(query.document, {})
                if not isinstance(document, dict):
                    raise RuntimeError("Export document layout is not an object")
                document[query.field] = rows
            else:
                documents[query.document] = rows
            row_counts[query.count_key] = len(rows)

    return {
        "documents": documents,
        "secrets": secrets_to_scrub,
        "row_counts": row_counts,
        "provider_secrets": secrets_to_scrub,
        "username": account.storage_owner_key,
    }


def account_document(account: Account) -> dict[str, Any]:
    return {
        "id": account.id,
        "issuer": account.issuer,
        "subject": account.subject,
        "email": account.verified_email_normalized or None,
        "username": account.storage_owner_key,
        "display_name": account.display_name,
        "role": account.role,
        "token_balance": float(account.token_balance),
        "setup_complete": account.setup_complete,
    }


def _scrub_text(text_value: str, secrets_to_scrub: set[str]) -> str:
    for secret_value in sorted(secrets_to_scrub, key=len, reverse=True):
        if secret_value:
            text_value = text_value.replace(secret_value, "[redacted]")
    return text_value


def _safe_logical(path: str) -> str | None:
    normalized = path.replace("\\", "/").strip("/")
    if not normalized:
        return None
    parts = normalized.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    return normalized


def _logical_from_local(rel_path: str, *, legacy: bool) -> str | None:
    rel = _safe_logical(rel_path)
    if rel is None:
        return None
    if rel.startswith("task/"):
        rel = "tasks/" + rel[len("task/") :]
    elif rel.startswith("chat_attachments/"):
        pass
    elif legacy and not rel.startswith("tasks/"):
        rel = "legacy/" + rel
    return rel


def _archive_path_for(logical: str) -> tuple[str, str]:
    """Return (archive path, category) for one logical storage path."""
    parts = logical.split("/")
    if parts[0] == "chat_attachments" and len(parts) >= 3:
        return "chat/attachments/" + "/".join(parts[1:]), "chat_attachments"
    if parts[0] == "tasks" and len(parts) >= 3:
        task_id = parts[1]
        rest = parts[2:]
        if ".artifacts" in rest:
            return "", "skipped"
        if len(rest) == 1 and rest[0].lower().endswith(NOTE_EXTENSIONS) and not rest[0].startswith("."):
            return f"notes/{task_id}/{rest[0]}", "notes"
    return f"files/{logical}", "files"


def _skipped_logical(logical: str) -> bool:
    parts = logical.split("/")
    if parts[0] == "exports":
        return True
    if parts[0] == "plugin_documents" and ".artifacts" in parts[1:]:
        return True
    if parts[0] == "tasks" and {".artifacts", ".regenerate", ".note_steps"}.intersection(parts[1:]):
        return True
    if parts[0] == "tasks" and parts[2:4] == ["slides_img", "previous_decks"]:
        return True
    if parts[-1] in _EXCLUDED_NAMES:
        return True
    return False


def _s3_logical(username: str, key: str) -> str | None:
    for prefix, mapped in object_storage_mappings(username):
        if key.startswith(prefix):
            rest = key[len(prefix) :]
            if not rest or rest.endswith("/"):
                return None
            logical = _safe_logical(mapped + rest)
            if logical is not None:
                return logical
    return None


def list_storage_entries(
    username: str,
    *,
    heartbeat: Callable[[], None] | None = None,
) -> list[StoredEntry]:
    """List every file in the user's storage namespace, deduplicated by logical path.

    Object storage is authoritative when enabled; local files fill in anything not stored there.
    """
    validated = validate_username(username)
    entries: dict[str, StoredEntry] = {}
    if use_object_storage():
        from app.shared.s3_service import S3Service

        storage = S3Service()
        for prefix in object_storage_prefixes(validated):
            for obj in storage.list_files_strict(prefix=prefix):
                if heartbeat is not None:
                    heartbeat()
                key = obj.get("name")
                if not isinstance(key, str) or not key:
                    continue
                logical = _s3_logical(validated, key)
                if logical is None or _skipped_logical(logical) or logical in entries:
                    continue
                size = obj.get("size", 0)
                entries[logical] = StoredEntry(
                    logical=logical,
                    location=key,
                    source="s3",
                    size=size if isinstance(size, int) and size > 0 else 0,
                )

    data_root = get_data_dir()
    local_roots = local_storage_roots(data_root, validated)
    for root, legacy in local_roots:
        if not os.path.isdir(root):
            continue
        for current, dirs, files in os.walk(root, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d not in {"exports", ".artifacts"})
            for name in sorted(files):
                if heartbeat is not None:
                    heartbeat()
                full = os.path.join(current, name)
                if os.path.islink(full) or not os.path.isfile(full):
                    continue
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                logical = _logical_from_local(rel, legacy=legacy)
                if logical is None or _skipped_logical(logical) or logical in entries:
                    continue
                entries[logical] = StoredEntry(
                    logical=logical,
                    location=full,
                    source="local",
                    size=os.path.getsize(full),
                )
    return [entries[key] for key in sorted(entries)]


def _iter_stored_entry_chunks(
    entry: StoredEntry,
    storage: Any | None,
    *,
    chunk_size: int | None = None,
) -> Iterator[bytes]:
    size = chunk_size or STREAM_CHUNK_SIZE
    if entry.source == "s3":
        if storage is None:
            from app.shared.s3_service import S3Service

            storage = S3Service()
        yield from storage.iter_object_chunks(entry.location, chunk_size=size)
        return
    with open(entry.location, "rb") as handle:
        while True:
            chunk = handle.read(size)
            if not chunk:
                break
            yield chunk


def _secret_byte_pattern(secrets_to_scrub: set[str]) -> re.Pattern[bytes] | None:
    ordered = sorted(
        {value.encode("utf-8") for value in secrets_to_scrub if value},
        key=len,
        reverse=True,
    )
    if not ordered:
        return None
    return re.compile(b"|".join(re.escape(value) for value in ordered))


def _write_scrubbed_entry(
    target: Any,
    chunks: Iterator[bytes],
    secrets_to_scrub: set[str],
    *,
    on_chunk: Callable[[], None] | None = None,
) -> None:
    """Stream one stored file into a ZIP entry, replacing secrets without loading it all.

    Matching works on UTF-8 bytes so arbitrary file contents stream unchanged, while the
    longest possible secret prefix stays buffered between chunks so a secret crossing a
    chunk boundary is still replaced.
    """
    pattern = _secret_byte_pattern(secrets_to_scrub)
    if pattern is None:
        for chunk in chunks:
            target.write(chunk)
            if on_chunk is not None:
                on_chunk()
        return
    max_secret_bytes = max(len(value.encode("utf-8")) for value in secrets_to_scrub if value)
    pending = b""

    def write_available(*, final: bool) -> None:
        nonlocal pending
        if final:
            output = pattern.sub(b"[redacted]", pending)
            pending = b""
        else:
            cutoff = len(pending) - (max_secret_bytes - 1)
            if cutoff <= 0:
                return
            parts: list[bytes] = []
            pos = 0
            for match in pattern.finditer(pending):
                start, end = match.span()
                if start >= cutoff:
                    break
                if start > pos:
                    parts.append(pending[pos:start])
                parts.append(b"[redacted]")
                pos = end
            if pos < cutoff:
                parts.append(pending[pos:cutoff])
                pos = cutoff
            output = b"".join(parts)
            pending = pending[pos:]
        if output:
            target.write(output)

    for chunk in chunks:
        pending += chunk
        write_available(final=False)
        if on_chunk is not None:
            on_chunk()
    write_available(final=True)


def build_export_archive(
    account: Account,
    *,
    export_id: str,
    on_progress: Callable[[str, int], None] | None = None,
) -> BuiltExport:
    """Collect the account's data and original files into one ZIP archive on disk."""
    last_progress = float("-inf")

    def report_progress(step: str, pct: int, *, force: bool = False) -> None:
        nonlocal last_progress
        if on_progress is None:
            return
        now = time.monotonic()
        if force or now - last_progress >= EXPORT_PROGRESS_HEARTBEAT_SECONDS:
            on_progress(step, pct)
            last_progress = now

    report_progress("collecting_data", 10, force=True)
    collected = collect_database_data(
        account,
        heartbeat=lambda: report_progress("collecting_data", 15),
    )
    report_progress("collecting_files", 35, force=True)
    entries = list_storage_entries(
        account.storage_owner_key,
        heartbeat=lambda: report_progress("collecting_files", 37),
    )
    classified: list[tuple[str, str, StoredEntry]] = []
    counts = {
        "account": 1,
        "notes": 0,
        "plugin_document_files": 0,
        "files": 0,
        "chat_attachments": 0,
        **collected["row_counts"],
    }
    for entry in entries:
        archive_path, category = _archive_path_for(entry.logical)
        if archive_path.startswith(("notes/", "files/", "chat/")):
            counts[category] += 1
            classified.append((archive_path, category, entry))

    total_source_size = sum(entry.size for _path, _category, entry in classified)
    if total_source_size > MAX_EXPORT_SOURCE_BYTES:
        raise ExportTooLargeError(EXPORT_TOO_LARGE_MESSAGE)

    secrets_to_scrub = set(collected["provider_secrets"])
    storage: Any | None = None
    if use_object_storage():
        from app.shared.s3_service import S3Service

        storage = S3Service()

    fd, temp_path = tempfile.mkstemp(
        prefix=".account-export-",
        suffix=".zip",
        dir=get_data_dir(),
    )
    os.close(fd)
    try:
        with zipfile.ZipFile(temp_path, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
            for index, (archive_path, _category, entry) in enumerate(classified):
                pct = 40 + int(45 * (index / max(1, len(classified))))
                report_progress("archiving_files", pct, force=index % 25 == 0)
                with archive.open(archive_path, "w") as target:
                    def on_chunk(current_pct: int = pct) -> None:
                        report_progress("archiving_files", current_pct)

                    _write_scrubbed_entry(
                        target,
                        _iter_stored_entry_chunks(entry, storage),
                        secrets_to_scrub,
                        on_chunk=on_chunk,
                    )
            report_progress("archiving_files", 88)
            for path, content in plugin_documents.export_files(account.storage_owner_key, account.subject):
                total_source_size += len(content.encode("utf-8"))
                if total_source_size > MAX_EXPORT_SOURCE_BYTES:
                    raise ExportTooLargeError(EXPORT_TOO_LARGE_MESSAGE)
                archive.writestr(path, _scrub_text(content, secrets_to_scrub).encode("utf-8"))
                counts["plugin_document_files"] += 1
                report_progress("archiving_files", 88)
            for path, document in sorted(collected["documents"].items()):
                encoded = json.dumps(
                    document,
                    ensure_ascii=False,
                    indent=2,
                    sort_keys=True,
                    default=_json_default,
                )
                archive.writestr(path, _scrub_text(encoded, secrets_to_scrub).encode("utf-8"))
                report_progress("archiving_files", 88)
            manifest = {
                "manifest_version": ACCOUNT_EXPORT_MANIFEST_VERSION,
                "export_id": export_id,
                "generated_at": _iso_z(_utc_now()),
                "counts": counts,
                "sections": sections_for_manifest(),
            }
            manifest_text = json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True)
            archive.writestr("manifest.json", manifest_text.encode("utf-8"))
        size_bytes = os.path.getsize(temp_path)
    except Exception:
        try:
            os.remove(temp_path)
        except FileNotFoundError:
            pass
        raise

    report_progress("finalizing", 90, force=True)
    return BuiltExport(
        path=temp_path,
        size_bytes=size_bytes,
        manifest=manifest,
        counts=counts,
    )


# --- Async task lifecycle ---------------------------------------------------------------


def _workflow(task: Task) -> dict[str, Any]:
    return (task.result or {}).get("workflow") or {} if isinstance(task.result, dict) else {}


def find_in_flight_export(clerk_user_id: str) -> Task | None:
    cutoff = _utc_now() - IN_FLIGHT_WINDOW
    for task in task_manager.get_active_tasks(clerk_user_id).values():
        if (
            task.type is TaskType.ACCOUNT_EXPORT
            and task.status in _RUNNING
            and task.updated_at >= cutoff
        ):
            return task
    return None


@contextmanager
def _export_start_guard(clerk_user_id: str) -> Iterator[None]:
    """Serialize find-then-create per user across API processes."""
    if _is_data_api() or getattr(getattr(engine, "dialect", None), "name", "") == "postgresql":
        with named_lock(f"account-export:{clerk_user_id}"):
            yield
        return
    with _START_LOCKS_GUARD:
        lock = _START_LOCKS.setdefault(clerk_user_id, threading.Lock())
    with lock:
        yield


def start_export(clerk_user_id: str) -> StartedExport:
    """Queue one export, reusing an in-flight export task for the same user."""
    with _export_start_guard(clerk_user_id):
        existing = find_in_flight_export(clerk_user_id)
        if existing is not None:
            return StartedExport(existing.id, existing.status.value, existing=True)
        task = task_manager.create_task(
            task_type=TaskType.ACCOUNT_EXPORT,
            model="",
            original_filename="account-data-export.zip",
            clerk_user_id=clerk_user_id,
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.PENDING,
            result={"workflow": {"type": "account_export"}},
        )
    try:
        dispatch_account_export(task_id=task.id)
    except Exception as exc:
        capture_error(exc, context="account-export-dispatch")
        logger.error(
            "Account export dispatch failed",
            exc_info=True,
            extra={
                "event_domain": "account",
                "event_action": "export_dispatch",
                "event_outcome": "failure",
                "fields": {"task_id": task.id},
            },
        )
        task_manager.update_task_status(
            task.id,
            TaskStatus.FAILED,
            error_message=EXPORT_GENERIC_ERROR_MESSAGE,
            result={"error_code": EXPORT_FAILED_ERROR_CODE},
        )
        raise DispatchError("Failed to start account data export") from exc
    return StartedExport(task.id, TaskStatus.PENDING.value, existing=False)


def export_archive_path(username: str, export_id: str) -> str:
    safe_id = "".join(ch for ch in export_id if ch.isalnum() or ch in "-_")
    return os.path.join(get_data_dir(), "users", validate_username(username), "exports", f"{safe_id}.zip")


def _remove_temp_file(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
    except OSError:
        logger.warning("Failed to remove export temporary file", exc_info=True)


def store_export_archive(username: str, export_id: str, source_path: str) -> str:
    """Upload the archive in object mode or move it into place in local mode.

    Object storage keeps only the uploaded archive; local mode replaces the destination atomically.
    Every failure path removes the temporary source file.
    """
    path = export_archive_path(username, export_id)
    if use_object_storage():
        storage: Any | None = None
        uploaded_key: str | None = None
        try:
            from app.shared.s3_service import S3Service

            uploaded_key = UniversalFileHandler._get_s3_key_from_path(path)
            if not uploaded_key:
                raise RuntimeError("Failed to store the export archive")
            storage = S3Service()
            if not storage.upload_file(source_path, uploaded_key, content_type="application/zip"):
                raise RuntimeError("Failed to store the export archive")
        except Exception:
            _remove_temp_file(source_path)
            raise
        try:
            os.remove(source_path)
        except FileNotFoundError:
            pass
        except Exception:
            if storage is not None and uploaded_key:
                try:
                    storage.delete_file(uploaded_key, missing_ok=True)
                except Exception:
                    logger.warning(
                        "Failed to remove uploaded export archive after temp cleanup failure",
                        exc_info=True,
                    )
            _remove_temp_file(source_path)
            raise
        return path

    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        os.replace(source_path, path)
    except Exception:
        _remove_temp_file(source_path)
        raise
    return path


def write_export_archive(username: str, export_id: str, data: bytes) -> str:
    """Store small archive bytes through the same streaming storage path as task exports."""
    fd, temp_path = tempfile.mkstemp(
        prefix=".account-export-",
        suffix=".zip",
        dir=get_data_dir(),
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        return store_export_archive(username, export_id, temp_path)
    except Exception:
        try:
            os.remove(temp_path)
        except FileNotFoundError:
            pass
        raise


def purge_stale_export_temp_files(*, now: datetime | None = None) -> int:
    """Remove account-export temporary ZIPs older than the in-flight window."""
    current = now or _utc_now()
    aware_current = current if current.tzinfo is not None else current.replace(tzinfo=timezone.utc)
    cutoff = aware_current.timestamp() - IN_FLIGHT_WINDOW.total_seconds()
    removed = 0
    try:
        with os.scandir(get_data_dir()) as entries:
            for entry in entries:
                if not entry.name.startswith(".account-export-"):
                    continue
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    if entry.stat(follow_symlinks=False).st_mtime >= cutoff:
                        continue
                    os.remove(entry.path)
                    removed += 1
                except FileNotFoundError:
                    continue
                except OSError:
                    logger.warning("Failed to remove stale export temporary file", exc_info=True)
    except FileNotFoundError:
        return 0
    except OSError:
        logger.warning("Failed to scan for stale export temporary files", exc_info=True)
    return removed


def remove_export_archive(username: str, export_id: str) -> None:
    """Remove a stored export archive from object storage and the local data root."""
    path = export_archive_path(username, export_id)
    try:
        UniversalFileHandler.remove(path, strict=True)
    except Exception:
        logger.warning("Failed to remove export archive", exc_info=True)


def find_export_archive_key(username: str, export_id: str) -> str | None:
    """Return the existing object-storage key for an export archive, or None."""
    if not use_object_storage():
        return None
    from app.shared.s3_service import S3Service

    storage = S3Service()
    path = export_archive_path(username, export_id)
    for key in UniversalFileHandler._s3_key_candidates(path):
        if storage.object_exists(key, strict=True):
            return key
    return None


def signed_export_archive_url(
    record: AccountExportRecord,
    *,
    content_disposition: str,
    now: datetime | None = None,
) -> str | None:
    """Presign a short-lived GET URL for the archive with the download filename."""
    key = find_export_archive_key(record.username, record.id)
    if key is None:
        return None
    current = now or _utc_now()
    deadline = current + timedelta(seconds=EXPORT_DOWNLOAD_URL_TTL_SECONDS)
    for value in (record.expires_at, record.download_token_expires_at):
        if value is not None and value < deadline:
            deadline = value
    expiration_seconds = max(1, int((deadline - current).total_seconds()))
    from app.shared.s3_service import S3Service

    url = S3Service().generate_signed_url(
        key,
        expiration_seconds=expiration_seconds,
        content_disposition=content_disposition,
    )
    if url is None:
        raise RuntimeError("Failed to sign the export download URL")
    return url


def purge_expired_exports(
    *,
    now: datetime | None = None,
    store: AccountStore | None = None,
    limit: int = 200,
    deadline: float | None = None,
) -> int:
    """Delete export archives and records whose seven-day retention has elapsed."""
    selected = store or get_lifecycle_store()
    current = now or _utc_now()
    purged = 0
    for record in selected.list_expired_exports(current, limit=limit):
        if deadline is not None and time.monotonic() >= deadline:
            logger.warning(
                "Expired export cleanup stopped at its time budget after %d purged",
                purged,
                extra={
                    "event_domain": "account",
                    "event_action": "export_purge",
                    "event_outcome": "time_budget",
                },
            )
            break
        try:
            path = export_archive_path(record.username, record.id)
            if not UniversalFileHandler.remove(path, strict=True):
                raise RuntimeError("Failed to remove expired export archive")
            if selected.delete_export(record.id):
                purged += 1
        except Exception:
            logger.exception(
                "Expired export cleanup failed; the record stays for the next run",
                extra={
                    "event_domain": "account",
                    "event_action": "export_purge",
                    "event_outcome": "failure",
                    "fields": {"export_id": record.id},
                },
            )
    return purged


def _export_file_name(username: str, now: datetime) -> str:
    return f"skiplec-export-{validate_username(username)}-{now:%Y%m%dT%H%M%SZ}.zip"


def _resolve_export_account(task: Task, store: AccountStore) -> Account | None:
    issuer = lifecycle_issuer()
    account = store.get(issuer, task.clerk_user_id)
    if account is not None:
        return account
    username = _workflow(task).get("username") or get_username_by_clerk_id(task.clerk_user_id)
    if not username:
        return None
    return store.get_by_storage_owner_key(issuer, str(username))


def run_account_export(task_id: str) -> None:
    """Worker body shared by Celery, ECS one-off and Lambda runtimes."""
    task = task_manager.get_task(task_id)
    if not task or task.type is not TaskType.ACCOUNT_EXPORT:
        raise RuntimeError(f"Task {task_id} is not an account export task")
    try:
        purge_stale_export_temp_files()
    except Exception:
        logger.warning("Failed to clean stale export temporary files", exc_info=True)
    if task.status in (TaskStatus.COMPLETED, TaskStatus.CANCELLED, TaskStatus.FAILED, TaskStatus.TIMED_OUT):
        return

    class _Stopped(Exception):
        pass

    def progress(step: str, pct: int) -> None:
        if not task_manager.update_task_status(
            task_id, TaskStatus.PROCESSING, progress=pct, current_step=step
        ):
            raise _Stopped()

    export_id = uuid4().hex
    username = ""
    store: AccountStore | None = None
    record: AccountExportRecord | None = None
    built: BuiltExport | None = None
    try:
        progress("starting", 1)
        store = get_lifecycle_store()
        account = _resolve_export_account(task, store)
        if account is None:
            raise RuntimeError("Task owner not found")
        username = account.storage_owner_key
        built = build_export_archive(account, export_id=export_id, on_progress=progress)
        with account_lifecycle_lock(account.issuer, username):
            current_account = store.get(account.issuer, account.subject)
            if current_account is None or current_account.deletion_due():
                raise RuntimeError("Task owner is no longer available")
        progress("storing_archive", 92)
        store_export_archive(username, export_id, built.path)
        completed_at = _utc_now()
        expires_at = completed_at + timedelta(days=EXPORT_RETENTION_DAYS)
        file_name = _export_file_name(username, completed_at)
        cleanup_archive = False
        with account_lifecycle_lock(account.issuer, username):
            current_account = store.get(account.issuer, account.subject)
            if current_account is None or current_account.deletion_due():
                raise RuntimeError("Task owner is no longer available")
            record = store.create_export(
                export_id=export_id,
                task_id=task.id,
                issuer=current_account.issuer,
                subject=current_account.subject,
                username=username,
                file_name=file_name,
                size_bytes=built.size_bytes,
                manifest_version=ACCOUNT_EXPORT_MANIFEST_VERSION,
                counts=built.counts,
                created_at=completed_at,
                completed_at=completed_at,
                expires_at=expires_at,
            )
            stored = task_manager.update_task_status(
                task.id,
                TaskStatus.COMPLETED,
                progress=100,
                current_step="completed",
                result={
                    "export_id": record.id,
                    "file_name": record.file_name,
                    "size_bytes": record.size_bytes,
                    "manifest_version": record.manifest_version,
                    "counts": record.counts,
                    "expires_at": _iso_z(record.expires_at),
                },
            )
            if not stored:
                try:
                    store.delete_export(record.id)
                except Exception:
                    logger.warning("Failed to remove rejected export record", exc_info=True)
                record = None
                cleanup_archive = True
        if cleanup_archive:
            remove_export_archive(username, export_id)
    except _Stopped:
        logger.info("Account export task %s stopped: it is no longer running", task_id)
        if built is not None:
            try:
                os.remove(built.path)
            except FileNotFoundError:
                pass
    except Exception as exc:
        if built is not None:
            try:
                os.remove(built.path)
            except FileNotFoundError:
                pass
        if username:
            remove_export_archive(username, export_id)
        if record is not None and store is not None:
            try:
                with account_lifecycle_lock(record.issuer, record.username):
                    store.delete_export(record.id)
            except Exception:
                logger.warning("Failed to remove orphan export record", exc_info=True)
        capture_error(exc, context="account-export")
        logger.error(
            "Account export task %s failed",
            task_id,
            exc_info=True,
            extra={
                "event_domain": "account",
                "event_action": "export",
                "event_outcome": "failure",
                "fields": {"task_id": task_id},
            },
        )
        too_large = isinstance(exc, ExportTooLargeError)
        task_manager.update_task_status(
            task_id,
            TaskStatus.FAILED,
            error_message=EXPORT_TOO_LARGE_MESSAGE if too_large else EXPORT_GENERIC_ERROR_MESSAGE,
            result={
                "error_code": EXPORT_TOO_LARGE_ERROR_CODE if too_large else EXPORT_FAILED_ERROR_CODE
            },
        )


# --- One-time download links ------------------------------------------------------------


def hash_download_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_download_token(
    store: AccountStore,
    record: AccountExportRecord,
    *,
    now: datetime | None = None,
) -> tuple[str, datetime]:
    """Issue a one-time download token for a completed, unexpired, not-yet-downloaded export."""
    current = now or _utc_now()
    if record.downloaded_at is not None:
        raise ExportGoneError("Export has already been downloaded")
    if record.expires_at is None or record.expires_at <= current:
        raise ExportGoneError("Export has expired")
    expires_at = min(current + timedelta(seconds=DOWNLOAD_LINK_TTL_SECONDS), record.expires_at)
    token = secrets.token_urlsafe(32)
    if not store.set_export_download_token(
        record.id,
        token_hash=hash_download_token(token),
        token_expires_at=expires_at,
    ):
        raise ExportGoneError("Export has already been downloaded")
    return token, expires_at


def validate_download_token(
    record: AccountExportRecord,
    token: str,
    *,
    now: datetime | None = None,
) -> None:
    """Check token possession, link expiry and export expiry before reading the archive."""
    current = now or _utc_now()
    if record.downloaded_at is not None or not record.download_token_hash:
        raise ExportGoneError("Download link has already been used")
    if record.expires_at is None or record.expires_at <= current:
        raise ExportGoneError("Export has expired")
    if record.download_token_expires_at is None or record.download_token_expires_at <= current:
        raise ExportGoneError("Download link has expired")
    if not secrets.compare_digest(hash_download_token(token), record.download_token_hash):
        raise ExportTokenInvalidError("Invalid download token")


def consume_download_token(
    store: AccountStore,
    record: AccountExportRecord,
    token: str,
    *,
    now: datetime | None = None,
) -> AccountExportRecord:
    """Atomically mark the export downloaded after validating the presented token."""
    current = now or _utc_now()
    validate_download_token(record, token, now=current)
    consumed = store.consume_export_download_token(
        record.id,
        token_hash=hash_download_token(token),
        now=current,
    )
    if consumed is None:
        raise ExportGoneError("Download link has already been used")
    return consumed
