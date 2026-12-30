"""
Path helper utilities for file and directory management.

Provides:
- Platform-aware data directory resolution
- Unified file access for local and S3 storage
- Support for both development and frozen (PyInstaller) modes

Moved from app.utils.path_helper to app.shared.path_helper during codebase restructuring.
"""

import fnmatch
import glob
import hashlib
import io
import json
import os
import stat
import sys
import tempfile
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from types import TracebackType
from typing import Any, TypeVar

from app.shared.logger import get_logger
from app.shared.storage_utils import use_object_storage

logger = get_logger(__name__)

T = TypeVar("T")

# Project structure constants
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../"))

# Frozen executable detection (PyInstaller)
_IS_FROZEN = getattr(sys, "frozen", False)
_DEV_DATA_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../data"))
_FROZEN_BASE_DIR = os.path.dirname(sys.executable) if _IS_FROZEN else ""

# Lambda runtime: only /tmp is writable. AWS_LAMBDA_FUNCTION_NAME is set automatically.
_LAMBDA_DATA_DIR = "/tmp/data"
_IS_LAMBDA = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))


class StorageReadError(Exception):
    """A stored file could not be read, so its existence and content are unknown."""


class StorageWriteError(Exception):
    """A result could not be saved to its authoritative store."""


class StorageFaultGate:
    """Refuses the queued calls of one thread pool once any of them hits a storage fault.

    The gate closes inside the failing worker, before that thread takes its next item,
    so no further paid call starts. Calls already running finish and keep their results.
    """

    def __init__(self) -> None:
        self._fault: StorageReadError | StorageWriteError | None = None

    def run(self, call: Callable[..., T], *args: Any, **kwargs: Any) -> T:
        if self._fault is not None:
            raise type(self._fault)(str(self._fault))
        try:
            return call(*args, **kwargs)
        except (StorageReadError, StorageWriteError) as exc:
            self._fault = exc
            raise


# =============================================================================
# Directory Functions
# =============================================================================


def get_data_dir() -> str:
    """
    Get the application data directory, creating it if needed.

    Returns:
        Absolute path to the data directory
    """
    if _IS_LAMBDA:
        data_path = _LAMBDA_DATA_DIR
    elif _IS_FROZEN:
        data_path = os.path.join(_FROZEN_BASE_DIR, "data")
    else:
        data_path = _DEV_DATA_DIR
    os.makedirs(data_path, exist_ok=True)
    return data_path


def get_app_path(subdir: str = "") -> str:
    """Return an application data path without creating directories."""
    if _IS_LAMBDA:
        base_dir = _LAMBDA_DATA_DIR
    else:
        base_dir = _FROZEN_BASE_DIR if _IS_FROZEN else _DEV_DATA_DIR
    return os.path.join(base_dir, subdir) if subdir else base_dir


def get_app_dir(subdir: str = "") -> str:
    """
    Get a writable application directory, creating it if needed.

    Args:
        subdir: Optional subdirectory path

    Returns:
        Absolute path to the directory
    """
    full_path = get_app_path(subdir)
    os.makedirs(full_path, exist_ok=True)
    return full_path


# =============================================================================
# S3 Key Utilities
# =============================================================================


def build_s3_key(username: str, task_folder: str, filename: str) -> str:
    """
    Build S3 key with the standardized structure.

    Format: users/{username}/tasks/{task_folder}/{filename}

    Args:
        username: The username for the file owner
        task_folder: The task folder identifier (e.g., "26-01-19-15-30")
        filename: The filename to store

    Returns:
        S3 key string in the standardized format
    """
    return f"users/{username}/tasks/{task_folder}/{filename}"


def build_s3_prefix(username: str, task_folder: str) -> str:
    """
    Build S3 prefix for a task folder.

    Format: users/{username}/tasks/{task_folder}

    Args:
        username: The username for the file owner
        task_folder: The task folder identifier

    Returns:
        S3 prefix string (without trailing slash)
    """
    return f"users/{username}/tasks/{task_folder}"


def parse_s3_key(s3_key: str) -> dict | None:
    """
    Parse an S3 key to extract username, task_folder, and filename.

    Args:
        s3_key: S3 key in format users/{username}/tasks/{task_folder}/{filename}

    Returns:
        Dictionary with 'username', 'task_folder', 'filename' keys, or None if invalid
    """
    parts = s3_key.split("/")
    if len(parts) >= 5 and parts[0] == "users" and parts[2] == "tasks":
        return {
            "username": parts[1],
            "task_folder": parts[3],
            "filename": "/".join(parts[4:]),  # Handle nested paths
        }
    return None


# =============================================================================
# Unified File Handler (Local + S3)
# =============================================================================


class TreeListing(list[str]):
    """Sorted relative paths from `list_tree` with per-file size and modification time."""

    def __init__(self, entries: list[dict]) -> None:
        self.entries = entries
        super().__init__(entry["path"] for entry in entries)


class UniversalFileHandle:
    """
    File-like context manager for UniversalFileHandler.open().

    For read modes ("r", "rb"): loads content from S3 first or local on first read.
    For write modes ("w", "wb"): buffers in memory and on close writes locally and uploads to S3.
    """

    def __init__(self, file_path: str, mode: str, encoding: str = "utf-8") -> None:
        self._path = file_path
        self._mode = mode
        self._encoding = encoding
        self._stream: io.BytesIO | io.StringIO | None = None
        self._closed = False
        self._write_buffer: bytes | str | None = None

    def _ensure_loaded(self) -> None:
        if self._stream is not None:
            return
        if "r" in self._mode:
            if "b" in self._mode:
                data = UniversalFileHandler.read_bytes(self._path)
                self._stream = io.BytesIO(data) if data is not None else io.BytesIO()
            else:
                data = UniversalFileHandler.read_file(self._path, encoding=self._encoding)
                self._stream = io.StringIO(data) if data is not None else io.StringIO()
        else:
            self._write_buffer = b"" if "b" in self._mode else ""

    def read(self, size: int = -1) -> bytes | str:
        self._ensure_loaded()
        if self._stream is None:
            raise OSError("file not open for reading")
        out = self._stream.read(size) if size >= 0 else self._stream.read()
        return out

    def readline(self, size: int = -1) -> bytes | str:
        self._ensure_loaded()
        if self._stream is None:
            raise OSError("file not open for reading")
        return self._stream.readline(size) if size >= 0 else self._stream.readline()

    def readlines(self, hint: int = -1) -> list[bytes] | list[str]:
        self._ensure_loaded()
        if self._stream is None:
            raise OSError("file not open for reading")
        return self._stream.readlines(hint) if hint >= 0 else self._stream.readlines()

    def write(self, data: bytes | str) -> int:
        if "r" in self._mode:
            raise OSError("file not open for writing")
        if self._write_buffer is None:
            self._write_buffer = b"" if "b" in self._mode else ""
        if isinstance(data, str) and "b" in self._mode:
            data = data.encode(self._encoding)
        elif isinstance(data, bytes) and "b" not in self._mode:
            data = data.decode(self._encoding)
        self._write_buffer = self._write_buffer + data
        return len(data)

    def writelines(self, lines: list[bytes] | list[str]) -> None:
        for line in lines:
            self.write(line)

    def close(self) -> None:
        if self._closed:
            return
        if self._write_buffer is not None:
            if isinstance(self._write_buffer, bytes):
                UniversalFileHandler.write_bytes(self._path, self._write_buffer)
            else:
                UniversalFileHandler.write_file(self._path, self._write_buffer, encoding=self._encoding)
            self._write_buffer = None
        self._closed = True

    def __enter__(self) -> "UniversalFileHandle":
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        self.close()
        return None

    @property
    def closed(self) -> bool:
        return self._closed


def _text_sha256(text: str) -> str:
    """Hash of a text file's content, equal before and after a text-mode read normalizes newlines."""
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


class UniversalFileHandler:
    """
    Unified file handler that transparently accesses local files and S3.

    Provides a seamless interface for file operations that automatically:
    - Downloads from S3 when files are not present locally
    - Uploads to S3 when files are written locally
    - Merges local and S3 file listings
    """

    @staticmethod
    def _get_s3_key_from_path(file_path: str) -> str | None:
        """
        Convert a local file path to an S3 key.

        This method supports the new path structure:
        - Local: backend/data/users/{username}/tasks/{task_folder}/{filename}
        - S3: users/{username}/tasks/{task_folder}/{filename}

        Also supports legacy structure for backward compatibility:
        - Local: backend/data/{username}/task/{task_folder}/{filename}
        - S3: {username}/task/{task_folder}/{filename}

        Args:
            file_path: Local file path

        Returns:
            S3 key (relative path) or None if path is outside data root
        """
        data_root = get_app_dir("")
        abs_path = os.path.abspath(file_path)
        if not abs_path.startswith(data_root):
            return None

        rel_path = os.path.relpath(abs_path, data_root).replace("\\", "/")

        # Check if it's already in the new structure
        # Expected: users/{username}/tasks/{task_folder}/{filename}
        parts = rel_path.split("/")
        if len(parts) >= 5 and parts[0] == "users" and parts[2] == "tasks":
            # Already in new format, return as-is
            return rel_path

        # Legacy format: {username}/task/{task_folder}/{filename}
        # Convert to new format: users/{username}/tasks/{task_folder}/{filename}
        if len(parts) >= 4 and parts[1] == "task":
            username = parts[0]
            task_folder = parts[2]
            filename = "/".join(parts[3:])
            return build_s3_key(username, task_folder, filename)

        # Unknown format, return as-is (might be a non-task file)
        return rel_path

    @staticmethod
    def _get_s3_service():
        """Get S3 service instance (lazy import to avoid circular imports)."""
        from app.shared.s3_service import S3Service

        return S3Service()

    @staticmethod
    def _s3_key_candidates(file_path: str) -> list[str]:
        """
        Return S3 key candidates for a local path (primary key + legacy variants).
        Returns empty list if path is outside data root.
        """
        s3_key = UniversalFileHandler._get_s3_key_from_path(file_path)
        if not s3_key:
            return []
        candidates = [s3_key]
        if s3_key.startswith("users/"):
            candidates.append(s3_key[len("users/") :])
        if "/tasks/" in s3_key:
            candidates.append(s3_key.replace("/tasks/", "/task/", 1))
            if "/files/" not in s3_key:
                prefix, remainder = s3_key.split("/tasks/", 1)
                if "/" in remainder:
                    task_folder, rest = remainder.split("/", 1)
                    candidates.append(f"{prefix}/tasks/{task_folder}/files/{rest}")
        seen = set()
        out = []
        for k in candidates:
            if k not in seen:
                seen.add(k)
                out.append(k)
        return out

    @staticmethod
    def ensure_file(file_path: str, *, strict: bool = False) -> bool:
        """
        Ensure a file exists locally, downloading from S3 if needed.

        Args:
            file_path: Path to the file

            strict: Return False only for confirmed absence; a failed lookup or
                download raises StorageReadError.

        Returns:
            True if file exists (locally or downloaded), False otherwise
        """
        if strict:
            try:
                os.stat(file_path)
                return True
            except FileNotFoundError:
                if not use_object_storage():
                    return False
            except OSError as exc:
                raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc
        elif os.path.exists(file_path):
            return True

        candidates = UniversalFileHandler._s3_key_candidates(file_path)
        if not candidates:
            return False

        try:
            parent_dir = os.path.dirname(file_path)
            if parent_dir:
                os.makedirs(parent_dir, exist_ok=True)
            s3_service = UniversalFileHandler._get_s3_service()
            s3_key = candidates[0]
            for key in candidates:
                if s3_service.download_file(key, file_path, strict=strict):
                    if key != s3_key:
                        logger.warning(f"[S3 FALLBACK] Downloaded {file_path} from s3://{s3_service.bucket_name}/{key}")
                    return True
                logger.warning(f"[S3 DOWNLOAD] Missing s3://{s3_service.bucket_name}/{key} for {file_path}")
            return False
        except Exception as e:
            logger.error(f"Error downloading from S3 for {file_path}: {e}")
            if strict:
                raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from e
            return False

    @staticmethod
    def read_file(file_path: str, encoding: str = "utf-8", *, strict: bool = False) -> str | None:
        """
        Read file content: try S3 first, then fallback to local (with ensure_file).

        Args:
            file_path: Path to the file
            encoding: File encoding (default: utf-8)
            strict: Read only from the authoritative store. Return None for confirmed
                absence and propagate access, transport and decoding failures.

        Returns:
            File content or None if file cannot be read
        """
        if strict:
            if use_object_storage():
                keys = UniversalFileHandler._s3_key_candidates(file_path)
                if not keys:
                    raise ValueError("Cannot determine the object key for a strict read")
                storage = UniversalFileHandler._get_s3_service()
                for key in keys:
                    data = storage.get_object_bytes(key, strict=True)
                    if data is not None:
                        return data.decode(encoding)
                return None
            try:
                with open(file_path, encoding=encoding) as source:
                    return source.read()
            except FileNotFoundError:
                return None

        s3_service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            data = s3_service.get_object_bytes(key)
            if data is not None:
                try:
                    return data.decode(encoding)
                except Exception as e:
                    logger.warning(f"Decode error for {file_path} from S3: {e}")
                    break
        if not UniversalFileHandler.ensure_file(file_path):
            return None
        try:
            with open(file_path, encoding=encoding) as f:
                return f.read()
        except Exception as e:
            logger.error(f"Error reading file {file_path}: {e}")
            return None

    @staticmethod
    def read_current_file(file_path: str, encoding: str = "utf-8") -> str | None:
        """Read for callers that recompute or overwrite a missing file.

        Returns None only when neither object storage nor this machine holds the file.
        A failed read raises StorageReadError; undecodable content raises UnicodeDecodeError.
        """
        try:
            if use_object_storage() and UniversalFileHandler._s3_key_candidates(file_path):
                content = UniversalFileHandler.read_file(file_path, encoding, strict=True)
                if content is not None:
                    return content
            with open(file_path, encoding=encoding) as source:
                return source.read()
        except FileNotFoundError:
            return None
        except UnicodeDecodeError:
            raise
        except Exception as exc:
            logger.error("Could not read %s: %s", file_path, exc)
            raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc

    @staticmethod
    def read_bytes(file_path: str, *, local_first: bool = False, strict: bool = False) -> bytes | None:
        """
        Read file as bytes: try S3 first by default, then fallback to local (with ensure_file).

        With ``local_first``, an available local copy is read directly before asking S3.
        With ``strict``, None means neither object storage nor this machine holds the
        file, and a failed read raises StorageReadError.

        Returns:
            File bytes or None if file cannot be read
        """
        if strict:
            try:
                if use_object_storage() and not (local_first and os.path.isfile(file_path)):
                    storage = UniversalFileHandler._get_s3_service()
                    for key in UniversalFileHandler._s3_key_candidates(file_path):
                        data = storage.get_object_bytes(key, strict=True)
                        if data is not None:
                            return data
                with open(file_path, "rb") as f:
                    return f.read()
            except FileNotFoundError:
                return None
            except Exception as exc:
                logger.error("Could not read %s: %s", file_path, exc)
                raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc
        if local_first and os.path.isfile(file_path):
            try:
                with open(file_path, "rb") as f:
                    return f.read()
            except Exception as e:
                logger.error(f"Error reading local file {file_path}: {e}")
        s3_service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            data = s3_service.get_object_bytes(key)
            if data is not None:
                return data
        if not UniversalFileHandler.ensure_file(file_path):
            return None
        try:
            with open(file_path, "rb") as f:
                return f.read()
        except Exception as e:
            logger.error(f"Error reading file {file_path}: {e}")
            return None

    @staticmethod
    def hash_file(file_path: str, *, allow_storage: bool = True) -> tuple[str, int] | None:
        """Stream a file through SHA-256; local file first, then object storage when allowed.

        Returns ``(sha256, size_bytes)`` or None when neither copy is readable.
        """
        if os.path.isfile(file_path):
            digest = hashlib.sha256()
            size = 0
            try:
                with open(file_path, "rb") as handle:
                    while chunk := handle.read(1024 * 1024):
                        digest.update(chunk)
                        size += len(chunk)
                return digest.hexdigest(), size
            except OSError as exc:
                logger.error(f"Error hashing local file {file_path}: {exc}")
        if not allow_storage:
            return None
        service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            digest = hashlib.sha256()
            size = 0
            try:
                stream = getattr(service, "iter_object_chunks", None)
                if callable(stream):
                    for chunk in stream(key, chunk_size=1024 * 1024):
                        digest.update(chunk)
                        size += len(chunk)
                    return digest.hexdigest(), size
                data = service.get_object_bytes(key)
            except FileNotFoundError:
                continue
            except Exception:
                if getattr(service, "object_exists", lambda _key: False)(key):
                    raise
                continue
            if data is None:
                continue
            digest.update(data)
            return digest.hexdigest(), len(data)
        return None

    @staticmethod
    def exists(file_path: str) -> bool:
        """
        Check if path exists: try S3 first (any key candidate), then fallback to os.path.exists.
        """
        s3_service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            if s3_service.object_exists(key):
                return True
        return os.path.exists(file_path)

    @staticmethod
    def isfile(file_path: str) -> bool:
        """
        Check if path is a file: try S3 first (object exists for any key candidate),
        then fallback to local (ensure_file + os.path.isfile).
        """
        s3_service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            if s3_service.object_exists(key):
                return True
        if not UniversalFileHandler.ensure_file(file_path):
            return False
        return os.path.isfile(file_path)

    @staticmethod
    def getsize(file_path: str) -> int | None:
        """
        Get file size in bytes: try S3 metadata first, then fallback to local (ensure_file + os.path.getsize).
        Returns None if file does not exist or is not a file.
        """
        s3_service = UniversalFileHandler._get_s3_service()
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            meta = s3_service.get_object_metadata(key)
            if meta is not None:
                return int(meta["size"])
        if not UniversalFileHandler.ensure_file(file_path):
            return None
        try:
            return os.path.getsize(file_path)
        except OSError:
            return None

    @staticmethod
    def list_file_stats(dir_path: str, pattern: str = "*") -> list[dict]:
        """Direct files in a directory with `path`, `size` and `modified_at` (epoch seconds).

        Object storage lists the task prefix; local disk uses stat on direct children.
        """
        entries: list[dict] = []
        if use_object_storage():
            key_prefix = UniversalFileHandler._get_s3_key_from_path(dir_path)
            if not key_prefix:
                return entries
            prefix = key_prefix.rstrip("/") + "/"
            try:
                files = UniversalFileHandler._get_s3_service().list_files(prefix=prefix)
            except Exception as e:
                logger.error(f"Error listing S3 files for {dir_path}: {e}")
                return entries
            for info in files:
                key = info.get("name") or ""
                if not key.startswith(prefix):
                    continue
                name = key[len(prefix) :]
                if "/" in name or not name or not fnmatch.fnmatch(name, pattern):
                    continue
                last_modified = info.get("last_modified")
                modified_at = last_modified.timestamp() if hasattr(last_modified, "timestamp") else None
                entries.append(
                    {
                        "path": os.path.abspath(os.path.join(dir_path, name)),
                        "size": int(info.get("size") or 0),
                        "modified_at": modified_at,
                    }
                )
            return entries

        for candidate in glob.glob(os.path.join(dir_path, pattern)):
            if not os.path.isfile(candidate):
                continue
            try:
                stat = os.stat(candidate)
            except OSError:
                continue
            entries.append(
                {
                    "path": os.path.abspath(candidate),
                    "size": stat.st_size,
                    "modified_at": stat.st_mtime,
                }
            )
        return entries

    @staticmethod
    def get_file_info(file_path: str, *, strict: bool = False) -> dict | None:
        """Size and modification time (epoch seconds) of a file, or None when absent.

        Object storage results also carry the matched `key`. With `strict`, None only
        denotes a missing file and a failed lookup raises StorageReadError.
        """
        if use_object_storage():
            service = UniversalFileHandler._get_s3_service()
            for key in UniversalFileHandler._s3_key_candidates(file_path):
                try:
                    meta = service.get_object_metadata(key, strict=strict)
                except Exception as exc:
                    if not strict:
                        raise
                    raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc
                if meta is None:
                    continue
                last_modified = meta.get("last_modified")
                modified_at = last_modified.timestamp() if hasattr(last_modified, "timestamp") else None
                return {"size": int(meta.get("size") or 0), "modified_at": modified_at, "key": key}
            return None
        try:
            stat = os.stat(file_path)
        except FileNotFoundError:
            return None
        except OSError as exc:
            if strict:
                raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc
            return None
        return {"size": stat.st_size, "modified_at": stat.st_mtime}

    @staticmethod
    def read_range(file_path: str, start: int, end: int, chunk_size: int = 64 * 1024):
        """Return an iterator yielding bytes `start..end` (inclusive) of a file.

        Local file opening and object-storage body acquisition happen inside the
        iterator, so closing it early (for example on client disconnect) releases
        the handle or streaming body. Absent files or keys yield nothing.
        """
        if end < start:
            return iter(())
        if use_object_storage():
            keys = UniversalFileHandler._s3_key_candidates(file_path)

            def s3_chunks():
                service = UniversalFileHandler._get_s3_service()
                for key in keys:
                    response = service.get_object_range(key, start, end)
                    if response is None:
                        continue
                    body = response["Body"]
                    remaining = end - start + 1
                    try:
                        for chunk in body.iter_chunks(chunk_size):
                            if not chunk:
                                continue
                            if len(chunk) > remaining:
                                chunk = chunk[:remaining]
                            remaining -= len(chunk)
                            yield chunk
                            if remaining <= 0:
                                break
                    finally:
                        close = getattr(body, "close", None)
                        if close:
                            close()
                    return

            return s3_chunks()

        def local_chunks():
            try:
                handle = open(file_path, "rb")
            except OSError:
                return
            remaining = end - start + 1
            with handle:
                handle.seek(start)
                while remaining > 0:
                    chunk = handle.read(min(chunk_size, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        return local_chunks()

    @staticmethod
    def write_bytes(
        file_path: str,
        data: bytes,
        content_type: str | None = None,
        *,
        require_s3_sync: bool = False,
    ) -> bool:
        """
        Write bytes to file: write locally then upload to S3.

        Args:
            file_path: Path to the file
            data: Raw bytes to write
            content_type: Optional S3 Content-Type (e.g. "image/png")
            require_s3_sync: When true and object storage is active, a failed
                upload removes the local file and the write reports failure.
                Otherwise the upload is best-effort.

        Returns:
            True if the write succeeded, False otherwise
        """
        try:
            parent_dir = os.path.dirname(file_path)
            if parent_dir:
                os.makedirs(parent_dir, exist_ok=True)
            with open(file_path, "wb") as f:
                f.write(data)
            uploaded = UniversalFileHandler.upload_file(file_path, content_type=content_type)
            if require_s3_sync and use_object_storage() and not uploaded:
                os.remove(file_path)
                return False
            return True
        except Exception as e:
            logger.error(f"Error writing file {file_path}: {e}")
            return False

    @staticmethod
    def list_tree(dir_path: str) -> TreeListing:
        """
        List every file under a directory recursively, merging local and S3 results.

        Returns sorted POSIX paths relative to `dir_path`, with each path's size and
        modification time available through `TreeListing.entries`. Raises when object
        storage cannot be listed, so callers never act on a partial listing.
        """
        entries: dict[str, dict] = {}
        for root, _dirs, files in os.walk(dir_path):
            for name in files:
                full = os.path.join(root, name)
                if os.path.islink(full):
                    continue
                relative = os.path.relpath(full, dir_path).replace(os.sep, "/")
                try:
                    stat = os.stat(full)
                    size = stat.st_size
                    modified_at = stat.st_mtime
                except OSError:
                    size = 0
                    modified_at = None
                entries[relative] = {"path": relative, "size": size, "modified_at": modified_at}
        if use_object_storage():
            key_prefix = UniversalFileHandler._get_s3_key_from_path(dir_path)
            if key_prefix:
                key_prefix = key_prefix.rstrip("/") + "/"
                for file_info in UniversalFileHandler._get_s3_service().list_files_strict(prefix=key_prefix):
                    key = file_info.get("name") or ""
                    if not key.startswith(key_prefix) or key.endswith("/"):
                        continue
                    relative = key[len(key_prefix) :]
                    last_modified = file_info.get("last_modified")
                    modified_at = (
                        last_modified.timestamp() if hasattr(last_modified, "timestamp") else None
                    )
                    size = int(file_info.get("size") or 0)
                    existing = entries.get(relative)
                    if existing is None:
                        entries[relative] = {
                            "path": relative,
                            "size": size,
                            "modified_at": modified_at,
                        }
                    else:
                        times = [
                            value
                            for value in (existing.get("modified_at"), modified_at)
                            if value is not None
                        ]
                        existing["modified_at"] = max(times) if times else None
                        existing["size"] = max(int(existing.get("size") or 0), size)
        return TreeListing([entries[path] for path in sorted(entries)])

    @staticmethod
    def list_local_entries_strict(dir_path: str) -> list[tuple[str, bool]]:
        """List literal child names and directory flags, propagating scan and stat errors."""
        entries = []
        with os.scandir(dir_path) as children:
            for child in children:
                mode = child.stat(follow_symlinks=False).st_mode
                if stat.S_ISDIR(mode) or stat.S_ISREG(mode):
                    entries.append((child.name, stat.S_ISDIR(mode)))
        return entries

    @staticmethod
    def list_files(dir_path: str, pattern: str = "*", *, strict: bool = False) -> list[str]:
        """
        List files in directory, merging local and S3 results.

        Args:
            dir_path: Directory path
            pattern: Glob pattern for filtering files
            strict: Raise StorageReadError when object storage cannot be listed,
                for callers that would act on a partial listing.

        Returns:
            List of absolute file paths
        """
        # Get local files
        local_files = {os.path.abspath(f) for f in glob.glob(os.path.join(dir_path, pattern))}

        # Get S3 files
        key_prefix = UniversalFileHandler._get_s3_key_from_path(dir_path)
        if key_prefix:
            if not key_prefix.endswith("/"):
                key_prefix += "/"
            try:
                storage = UniversalFileHandler._get_s3_service()
                listing = storage.list_files_strict if strict else storage.list_files
                for file_info in listing(prefix=key_prefix):
                    key = file_info["name"]
                    if key.startswith(key_prefix):
                        rel_name = key[len(key_prefix) :]
                        # Only include direct children (not in subdirectories)
                        if "/" not in rel_name and fnmatch.fnmatch(rel_name, pattern):
                            local_files.add(os.path.abspath(os.path.join(dir_path, rel_name)))
            except Exception as e:
                logger.error(f"Error listing S3 files: {e}")
                if strict:
                    raise StorageReadError(f"Could not list {os.path.basename(dir_path)}; try again later") from e

        return list(local_files)

    @staticmethod
    def has_any_files(dir_path: str, *, strict: bool = False) -> bool:
        """
        Check if a directory has any files locally or in S3.

        This is a lightweight existence check for task folders that may only
        exist in object storage (no local directory yet). With ``strict``, an
        unlistable store raises StorageReadError.
        """
        # Local check (recursive)
        try:
            if os.path.isfile(dir_path):
                return True
            if os.path.isdir(dir_path):
                for _, _, files in os.walk(dir_path):
                    if files:
                        return True
        except Exception as e:
            logger.error(f"Error checking local files for {dir_path}: {e}")

        # S3 check (prefix-based, recursive)
        key_prefix = UniversalFileHandler._get_s3_key_from_path(dir_path)
        if key_prefix:
            if not key_prefix.endswith("/"):
                key_prefix += "/"
            try:
                storage = UniversalFileHandler._get_s3_service()
                listing = storage.list_files_strict if strict else storage.list_files
                return len(listing(prefix=key_prefix)) > 0
            except Exception as e:
                logger.error(f"Error checking S3 files for {dir_path}: {e}")
                if strict:
                    raise StorageReadError(f"Could not list {os.path.basename(dir_path)}; try again later") from e

        return False

    @staticmethod
    def upload_file(file_path: str, content_type: str | None = None) -> bool:
        """
        Upload a local file to S3.

        Args:
            file_path: Path to the file to upload
            content_type: Optional S3 Content-Type (e.g. "image/png")

        Returns:
            True if upload succeeded, False otherwise
        """
        if not os.path.exists(file_path):
            return False

        s3_key = UniversalFileHandler._get_s3_key_from_path(file_path)
        if not s3_key:
            return False

        try:
            return UniversalFileHandler._get_s3_service().upload_file(
                file_path, s3_key, content_type=content_type
            )
        except Exception as e:
            logger.error(f"Error uploading to S3: {e}")
            return False

    @staticmethod
    def remove(file_path: str, *, strict: bool = False) -> bool:
        """
        Remove a file: delete from S3 (all key candidates) then from local if present.
        Returns True if at least one deletion succeeded or file was already absent.
        Strict removal requires every configured object key and the local file to be gone.
        """
        if strict:
            if use_object_storage():
                keys = UniversalFileHandler._s3_key_candidates(file_path)
                if not keys:
                    raise ValueError("Cannot determine the object key for a strict removal")
                storage = UniversalFileHandler._get_s3_service()
                for key in keys:
                    if not storage.delete_file(key, missing_ok=True):
                        return False
            try:
                os.remove(file_path)
            except FileNotFoundError:
                pass
            return True

        s3_service = UniversalFileHandler._get_s3_service()
        any_s3 = False
        for key in UniversalFileHandler._s3_key_candidates(file_path):
            if s3_service.delete_file(key):
                any_s3 = True
        if os.path.exists(file_path) and os.path.isfile(file_path):
            try:
                os.remove(file_path)
                return True
            except OSError as e:
                logger.error(f"Error removing local file {file_path}: {e}")
                return any_s3
        return True

    @staticmethod
    def open(
        file_path: str,
        mode: str = "r",
        encoding: str = "utf-8",
        *,
        buffering: int = -1,
        errors: str | None = None,
        newline: str | None = None,
    ) -> "UniversalFileHandle":
        """
        Open a file with S3-first read and local-then-S3 write.

        Modes: "r", "rb", "w", "wb". For "r"/"rb" reads from S3 first, then local.
        For "w"/"wb" buffers in memory and on close writes locally and uploads to S3.

        Usage:
            with UniversalFileHandler.open(path, "rb") as f:
                data = f.read()
        """
        return UniversalFileHandle(file_path, mode, encoding=encoding)

    @staticmethod
    def load_checkpoint(
        paths: tuple[str, ...],
        accept: Callable[[list[str]], T | None],
    ) -> T | None:
        """``accept`` of the first complete copy it takes: the stored files, then this machine's.

        ``accept`` returns None for a copy that does not match the current input. A failed
        upload leaves the newer copy on this machine; taking that copy uploads it again.
        """
        remote = use_object_storage() and all(UniversalFileHandler._s3_key_candidates(path) for path in paths)
        sources = [UniversalFileHandler.read_local_copy]
        if remote:
            sources.insert(0, UniversalFileHandler.read_stored)
        for read in sources:
            try:
                contents = [content for path in paths if (content := read(path))]
            except UnicodeDecodeError:
                continue
            if len(contents) != len(paths) or (result := accept(contents)) is None:
                continue
            if remote and read == UniversalFileHandler.read_local_copy:
                UniversalFileHandler.write_checkpoints(dict(zip(paths, contents, strict=True)))
            return result
        return None

    @staticmethod
    def load_checkpoint_pair(
        body_path: str,
        meta_path: str,
        accept: Callable[[str, dict[str, Any]], T | None],
    ) -> T | None:
        """``load_checkpoint`` of a ``checkpoint_pair``: only a meta naming exactly its body reaches ``accept``."""

        def accept_pair(contents: list[str]) -> T | None:
            raw, body = contents
            try:
                meta = json.loads(raw)
            except ValueError:
                return None
            if not isinstance(meta, dict) or meta.get("content_sha256") != _text_sha256(body):
                return None
            return accept(body, meta)

        return UniversalFileHandler.load_checkpoint((meta_path, body_path), accept_pair)

    @staticmethod
    def checkpoint_pair(body_path: str, body: str, meta_path: str, meta: Mapping[str, Any]) -> dict[str, str]:
        """The files of a paid result and its meta, ready for ``write_checkpoints``.

        The meta records the body's hash: each file uploads on its own, so a failed
        upload can leave a new meta beside an older body.
        """
        stamped = {**meta, "content_sha256": _text_sha256(body)}
        return {body_path: body, meta_path: json.dumps(stamped, ensure_ascii=False, indent=2)}

    @staticmethod
    def read_stored(file_path: str) -> str | None:
        try:
            return UniversalFileHandler.read_file(file_path, strict=True)
        except UnicodeDecodeError:
            raise
        except Exception as exc:
            logger.error("Could not read %s: %s", file_path, exc)
            raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc

    @staticmethod
    def read_local_copy(file_path: str) -> str | None:
        """This machine's copy alone, which a failed upload leaves newer than the stored file."""
        try:
            with open(file_path, encoding="utf-8") as source:
                return source.read()
        except FileNotFoundError:
            return None
        except UnicodeDecodeError:
            raise
        except OSError as exc:
            raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc

    @staticmethod
    def write_local_copy(file_path: str, content: str) -> None:
        """Replace this machine's copy alone, leaving the stored file as it is."""
        parent = os.path.dirname(file_path)
        os.makedirs(parent, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", dir=parent, prefix=".skiplec-", suffix=".tmp", delete=False
        ) as staged:
            staged.write(content)
        os.replace(staged.name, file_path)

    @staticmethod
    def write_checkpoints(files: Mapping[str, str]) -> None:
        """Save the files of one paid result: each is attempted, then the first failure raises."""
        failure: StorageWriteError | None = None
        for path, content in files.items():
            try:
                UniversalFileHandler.write_checkpoint(path, content)
            except StorageWriteError as exc:
                failure = failure or exc
        if failure is not None:
            raise failure

    @staticmethod
    def write_checkpoint(file_path: str, content: str) -> None:
        """Save a paid result, confirming it reached the authoritative store.

        A failed upload keeps a local copy, so a rerun on this machine reuses the
        result, and raises StorageWriteError so the caller stops further paid calls.
        A local temporary path has no object key: the local write is authoritative.
        """
        remote = use_object_storage() and UniversalFileHandler._get_s3_key_from_path(file_path) is not None
        if UniversalFileHandler.write_file(file_path, content, require_s3_sync=remote):
            return
        if remote:
            UniversalFileHandler.write_file(file_path, content)
        raise StorageWriteError(f"Could not save {os.path.basename(file_path)}; try again later")

    @staticmethod
    @contextmanager
    def reserve_local_space(file_path: str, size: int) -> Iterator[None]:
        """Hold `size` written bytes beside `file_path` until the block exits.

        Writing real bytes makes a full disk fail here, before a paid call starts.
        """
        parent = os.path.dirname(file_path)
        temporary_path: str | None = None
        try:
            try:
                if parent:
                    os.makedirs(parent, exist_ok=True)
                with tempfile.NamedTemporaryFile(
                    mode="wb", dir=parent or ".", prefix=".skiplec-", suffix=".tmp", delete=False
                ) as staged:
                    temporary_path = staged.name
                    chunk = b"\0" * (64 * 1024)
                    remaining = size
                    while remaining > 0:
                        piece = chunk if remaining >= len(chunk) else b"\0" * remaining
                        staged.write(piece)
                        remaining -= len(piece)
                    staged.flush()
                    os.fsync(staged.fileno())
            except OSError as exc:
                raise StorageWriteError(f"Could not reserve space for {os.path.basename(file_path)}") from exc
            yield
        finally:
            if temporary_path:
                try:
                    os.remove(temporary_path)
                except OSError:
                    pass

    @staticmethod
    def write_file(
        file_path: str,
        content: str,
        encoding: str = "utf-8",
        *,
        require_s3_sync: bool = False,
        sync_search_index: bool = True,
        content_type: str | None = None,
    ) -> bool:
        """
        Atomically write content to file locally and sync to S3.

        Args:
            file_path: Path to the file
            content: Content to write
            encoding: File encoding (default: utf-8)
            require_s3_sync: When true, upload to the target S3 key before the
                local replacement and fail without replacing the local file if
                the upload cannot be confirmed.
            sync_search_index: When true, update the note search projection for note files.
            content_type: Optional S3 Content-Type for the uploaded object.

        Returns:
            True if write succeeded, False otherwise
        """
        temporary_path: str | None = None
        uploaded_to_target = False
        try:
            if sync_search_index and os.path.basename(file_path) in {"note.md", "note.html", "welcome_note.html"}:
                key = UniversalFileHandler._get_s3_key_from_path(file_path)
                parts = parse_s3_key(key) if key else None
                if parts:
                    from app.notes.search_index import begin_update, sync_projection
                    sync_projection(begin_update, parts["username"], parts["task_folder"], parts["filename"])
            parent_dir = os.path.dirname(file_path)
            if parent_dir:
                os.makedirs(parent_dir, exist_ok=True)
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding=encoding,
                # A target can use the entire filename budget. Keep the staged
                # file short and on the same filesystem for atomic replacement.
                dir=parent_dir or ".",
                prefix=".skiplec-",
                suffix=".tmp",
                delete=False,
            ) as f:
                temporary_path = f.name
                f.write(content)

            if require_s3_sync and use_object_storage():
                s3_key = UniversalFileHandler._get_s3_key_from_path(file_path)
                if not s3_key:
                    logger.error("Cannot derive S3 key for required synchronized write: %s", file_path)
                    return False
                uploaded_to_target = UniversalFileHandler._get_s3_service().upload_file(
                    temporary_path,
                    s3_key,
                    content_type=content_type,
                )
                if not uploaded_to_target:
                    return False

            os.replace(temporary_path, file_path)
            temporary_path = None
            if not uploaded_to_target:
                # Best-effort S3 sync (don't fail if S3 upload fails)
                UniversalFileHandler.upload_file(file_path, content_type=content_type)
            if sync_search_index and os.path.basename(file_path) in {"note.md", "note.html", "welcome_note.html"}:
                key = UniversalFileHandler._get_s3_key_from_path(file_path)
                parts = parse_s3_key(key) if key else None
                if parts:
                    from app.notes.search_index import sync_projection, upsert_note
                    sync_projection(upsert_note, parts["username"], parts["task_folder"], parts["filename"], content)
            return True
        except Exception as e:
            logger.error(f"Error writing file {file_path}: {e}")
            return False
        finally:
            if temporary_path:
                try:
                    os.remove(temporary_path)
                except OSError:
                    pass
