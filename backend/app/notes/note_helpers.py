"""
Shared helper functions and models for the notes package.

Contains storage abstraction, versioning, file reading, and Pydantic models
used across note listing, CRUD, and export routes.
"""

import hashlib
import json
import os
import re
import threading
import unicodedata
from datetime import datetime
from io import StringIO
from typing import Any, Literal

from botocore.exceptions import ClientError
from pydantic import BaseModel, Field, model_validator

from app.document_parsing.screenshot_failure import ScreenshotFailure
from app.document_parsing.task_service import TaskType, task_manager
from app.note_generation.chaptered.models import OutlineFallback
from app.notes.heading import _MARKDOWN
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler, build_s3_key, build_s3_prefix
from app.shared.s3_service import S3Service
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)

# Per-task locks for atomic version check + save operations (reentrant for nested save helpers)
_task_locks: dict[str, Any] = {}
_task_locks_lock = threading.Lock()

# Supported note file extensions
NOTE_EXTENSIONS = (".html", ".md")
# Single-note generation writes a converted sidecar next to note.md; it is not the note.
AUXILIARY_NOTE_FILES = frozenset({"note_with_images.md"})


def _is_auxiliary_note_file(file_name: str) -> bool:
    """Whether `file_name` is a generated companion file rather than a note."""
    return file_name.lower() in AUXILIARY_NOTE_FILES


def _get_task_lock(username: str, task_id: str) -> Any:
    """Get or create a reentrant per-task lock for atomic save operations."""
    key = f"{username}:{task_id}"
    with _task_locks_lock:
        if key not in _task_locks:
            _task_locks[key] = threading.RLock()
        return _task_locks[key]


class NoteItem(BaseModel):
    """Represents a note file (HTML or Markdown)."""

    task_id: str
    file_name: str
    mtime: float
    size: int
    display_name: str | None = None
    heading: str | None = None
    note_type: Literal["html", "markdown"] = "html"
    folder_id: str | None = None
    course_id: str | None = None
    sort_order: int = 0
    pinned: bool = False
    created_at: float | None = None  # epoch seconds from the task row; None for legacy notes without one
    shared_source_task_id: str | None = None


class DeleteNoteResponse(BaseModel):
    success: bool
    message: str
    task_id: str
    # True when the note went to the trash and `POST /trash/note/{task_id}/restore` brings it back.
    restorable: bool = False


class NoteContentResponse(BaseModel):
    """Response model for getting note content with version info."""

    task_id: str
    format: str = "markdown"
    content: str
    version: int
    updated_at: str | None = None
    chaptered: bool = False  # note_parts/outline.json exists: chapters can be regenerated one at a time
    outline_fallback: OutlineFallback | None = None  # the outline was split deterministically instead of by the model
    screenshot_failure: ScreenshotFailure | None = None
    transcript_coarse_seconds: int | None = None
    acceptance: dict[str, Any] | None = None


MAX_NOTE_CONTENT_LENGTH = 5_000_000  # Markdown content, 5MB limit


class SaveNoteRequest(BaseModel):
    """Request model for saving note content."""

    content: str = Field(..., max_length=MAX_NOTE_CONTENT_LENGTH)
    version: int  # For optimistic locking
    source: Literal["edit", "replace", "generate"] = "edit"
    before_replace_content: str | None = Field(None, max_length=MAX_NOTE_CONTENT_LENGTH)
    in_flight_sha256: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")

    @model_validator(mode="after")
    def validate_before_replace_content(self) -> "SaveNoteRequest":
        if self.before_replace_content is not None and self.source not in ("replace", "generate"):
            raise ValueError("before_replace_content requires source='replace' or 'generate'")
        return self


class SaveNoteResponse(BaseModel):
    """Response model for save note operation."""

    success: bool
    version: int
    saved_at: str


class RenameNoteRequest(BaseModel):
    """Request model for renaming a note (updating its H1 title)."""

    new_title: str = Field(..., min_length=1, max_length=500)


class RenameNoteResponse(BaseModel):
    """Response model for rename note operation."""

    success: bool
    new_title: str
    new_file_name: str


def load_screenshot_failure(folder: str, task_id: str, clerk_user_id: str) -> ScreenshotFailure | None:
    # A later retry can restore the frames without changing the original recording task.
    if UniversalFileHandler.exists(os.path.join(folder, "frames", "all_pages.json")):
        return None

    # An enrichment recording added later has no screenshots of its own and leaves the failure in place.
    for task in task_manager.get_tasks_by_folder(task_id, clerk_user_id, TaskType.RECORDING):
        if failure := (task.result or {}).get("screenshot_failure"):
            return ScreenshotFailure.model_validate(failure)
    return None


def load_transcript_precision(folder: str) -> int | None:
    """Seconds the note transcript's text-only cues span, or None when it has segment timestamps."""
    path = os.path.join(folder, "transcript.input.json")
    try:
        raw = UniversalFileHandler.read_file(path)
    except Exception:
        logger.warning("Could not read transcript metadata for %s", folder, exc_info=True)
        return None
    if raw is None:
        return None
    try:
        meta = json.loads(raw)
    except ValueError:
        logger.warning("Transcript metadata for %s is not valid JSON", folder)
        return None
    if not isinstance(meta, dict):
        return None
    value = meta.get("coarse_seconds")
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return None
    return value


def load_acceptance(task_folder: str) -> dict[str, Any] | None:
    """Error issues from failed acceptance reports of the note and its slide/recording artifacts."""
    from app.kernel.artifacts import (
        Artifact,
        get_artifact_store,
        previous_restorable_version,
        workspace_for_task_folder,
    )
    from app.kernel.validation import BASIC_KINDS

    try:
        workspace = workspace_for_task_folder(task_folder)
        store = get_artifact_store()
        heads = store.list_heads(workspace)
        relevant = [
            head
            for head in heads
            if head.kind == "note.final"
            or (head.kind in BASIC_KINDS and head.kind.startswith(("slides.", "recording.")))
        ]
        issues: list[dict[str, Any]] = []
        failed: list[Artifact] = []
        for head in relevant:
            acceptance = head.failed_acceptance
            if acceptance is None:
                continue
            entries = [
                item
                for item in acceptance.get("issues", [])
                if isinstance(item, dict) and item.get("severity") == "error"
            ]
            if not entries:
                continue
            failed.append(head)
            for item in entries:
                issues.append(
                    {
                        "kind": head.kind,
                        "code": item.get("code"),
                        "severity": item.get("severity"),
                        "message": item.get("message"),
                        "location": item.get("location"),
                    }
                )
        if not issues:
            return None
        failed.sort(key=lambda head: (head.kind, head.key))
        material = "\n".join(
            f"{head.id}:{(head.content_ref or {}).get('sha256') or ''}" for head in failed
        )
        previous = None
        note = next((head for head in failed if head.kind == "note.final" and head.key == "note"), None)
        if note:
            try:
                previous = previous_restorable_version(note, store.history(workspace, note.kind, note.key))
            except Exception:
                logger.warning("Could not load previous note version for %s", task_folder, exc_info=True)
        return {
            "issues": issues,
            "report_id": hashlib.sha256(material.encode("utf-8")).hexdigest(),
            "previous_version_id": previous.id if previous else None,
        }
    except Exception:
        logger.warning("Could not load acceptance for %s", task_folder, exc_info=True)
        return None


def _use_object_storage() -> bool:
    """Check if S3 object storage should be used instead of local disk.

    Delegates to shared utility; kept as underscore-prefixed wrapper for
    backward compatibility with existing imports across the notes package.
    """
    from app.shared.storage_utils import use_object_storage

    return use_object_storage()


def _get_s3_key_for_task_file(username: str, task_id: str, file_path: str = "") -> str:
    """
    Compute S3 key for a file in a user's task folder.
    Uses build_s3_key/build_s3_prefix utilities for new path structure.

    New S3 key format: users/{username}/tasks/{task_id}/{file_path}

    Args:
        username: The username
        task_id: The task folder ID
        file_path: Optional relative file path within the task folder

    Returns:
        S3 key like "users/{username}/tasks/{task_id}/{file_path}"
    """
    if file_path:
        # Clean up file_path - ensure forward slashes
        clean_file_path = file_path.replace("\\", "/").replace(os.sep, "/")
        key = build_s3_key(username, task_id, clean_file_path)
    else:
        # Return prefix for the task folder
        key = build_s3_prefix(username, task_id)

    logger.debug(
        "Note storage key computed",
        extra={
            "event_domain": "storage",
            "event_action": "note_key_compute",
            "event_outcome": "success",
            "fields": {"username": username, "file_path": file_path, "s3_key": key},
        },
    )
    return key


def _get_note_version(username: str, task_id: str, *, strict: bool = False) -> int:
    """
    Get the current version number of a note.
    Returns 0 if no version file exists (new note). With ``strict``, storage or
    decoding errors propagate instead of looking like a missing version file.
    """
    if _use_object_storage():
        s3 = S3Service()
        key = _get_s3_key_for_task_file(username, task_id, ".note_version")
        try:
            obj = s3.s3_client.get_object(Bucket=s3.bucket_name, Key=key)
            return int(obj["Body"].read().decode("utf-8").strip())
        except Exception as exc:
            if strict:
                response = getattr(exc, "response", None)
                code = response.get("Error", {}).get("Code", "") if isinstance(response, dict) else ""
                if code not in {"NoSuchKey", "NotFound", "404"}:
                    raise
            return 0
    else:
        task_dir = resolve_user_task_folder(username, task_id)
        version_file = os.path.join(task_dir, ".note_version")
        try:
            with open(version_file, encoding="utf-8") as f:
                return int(f.read().strip())
        except FileNotFoundError:
            return 0
        except Exception:
            if strict:
                raise
            return 0


def _set_note_version(username: str, task_id: str, version: int) -> None:
    """
    Set the version number of a note.
    """
    if _use_object_storage():
        s3 = S3Service()
        key = _get_s3_key_for_task_file(username, task_id, ".note_version")
        s3.s3_client.put_object(
            Bucket=s3.bucket_name,
            Key=key,
            Body=str(version).encode("utf-8"),
            ContentType="text/plain",
        )
    else:
        task_dir = resolve_user_task_folder(username, task_id)
        version_file = os.path.join(task_dir, ".note_version")
        with open(version_file, "w", encoding="utf-8") as f:
            f.write(str(version))


def _find_note_md_file(username: str, task_id: str, *, strict: bool = False) -> str:
    """
    Find the current markdown note file in a task folder.

    Returns the filename of the most recently modified top-level .md file
    (chapter drafts under ``note_parts/`` are excluded).
    Falls back to "note.md" if none found.
    With ``strict``, an unlistable store raises StorageReadError.
    """
    if _use_object_storage():
        s3 = S3Service()
        prefix = f"{_get_s3_key_for_task_file(username, task_id)}/"
        try:
            candidates: list[tuple[float, str]] = []
            for obj in (s3.list_files_strict if strict else s3.list_files)(prefix=prefix):
                key = obj.get("name") or ""
                if key.startswith(prefix) and "/" not in key[len(prefix) :]:
                    fname = key[len(prefix) :]
                    if (
                        fname.lower().endswith(".md")
                        and not fname.startswith(".")
                        and not _is_auxiliary_note_file(fname)
                    ):
                        mtime = obj.get("last_modified")
                        mtime_ts = mtime.timestamp() if isinstance(mtime, datetime) else 0.0
                        candidates.append((mtime_ts, fname))
            if candidates:
                candidates.sort(key=lambda item: item[0], reverse=True)
                return candidates[0][1]
        except Exception as exc:
            if strict:
                raise StorageReadError(f"Could not list the notes of {task_id}; try again later") from exc
    else:
        task_dir = resolve_user_task_folder(username, task_id)
        if os.path.isdir(task_dir):
            candidates_local: list[tuple[float, str]] = []
            for fname in os.listdir(task_dir):
                if (
                    fname.lower().endswith(".md")
                    and not fname.startswith(".")
                    and not _is_auxiliary_note_file(fname)
                ):
                    fpath = os.path.join(task_dir, fname)
                    try:
                        candidates_local.append((os.path.getmtime(fpath), fname))
                    except OSError:
                        candidates_local.append((0.0, fname))
            if candidates_local:
                candidates_local.sort(key=lambda item: item[0], reverse=True)
                return candidates_local[0][1]
    return "note.md"


def _delete_note_file(
    username: str, task_id: str, file_name: str, *, strict: bool = False, update_search: bool = True
) -> None:
    """Delete a specific note file; strict cleanup propagates storage failures."""
    if _use_object_storage():
        s3 = S3Service()
        key = _get_s3_key_for_task_file(username, task_id, file_name)
        try:
            response = s3.s3_client.delete_object(Bucket=s3.bucket_name, Key=key)
            if strict and response is False:
                raise RuntimeError("Note object deletion failed")
        except Exception:
            if strict:
                raise
            logger.warning(
                "Note object deletion failed",
                exc_info=True,
                extra={
                    "event_domain": "storage",
                    "event_action": "note_delete",
                    "event_outcome": "failure",
                    "fields": {"s3_key": key},
                },
            )
    else:
        task_dir = resolve_user_task_folder(username, task_id)
        file_path = os.path.join(task_dir, file_name)
        if os.path.isfile(file_path):
            os.remove(file_path)

    if update_search:
        from app.notes.search_index import delete_file, sync_projection

        sync_projection(delete_file, username, task_id, file_name)


_UNSAFE_FILENAME_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f/\\]")
_DISPLAY_NAME_UNSAFE_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_MAX_NOTE_FILENAME_BYTES = 250


def sanitize_note_display_name(title: str) -> str:
    """A single-line note name with control characters and bidi overrides removed."""
    safe = _DISPLAY_NAME_UNSAFE_CHARS.sub("", title)
    safe = re.sub(r"\s+", " ", safe).strip()
    return safe or "note"


def _title_prefix(title: str, *, max_bytes: int | None = None, max_chars: int | None = None) -> str:
    """Keep marks, emoji modifiers, joined emoji and flag pairs with their base at both limits."""
    start = count = used = 0
    for i, char in enumerate(title):
        if i == 0 or not (
            unicodedata.category(char).startswith("M")
            or "\U0001f3fb" <= char <= "\U0001f3ff"
            or char == "\u200d"
            or title[i - 1] == "\u200d"
            or (i == start + 1 and "🇦" <= title[start] <= "🇿" and "🇦" <= char <= "🇿")
        ):
            if count == max_chars:
                return title[:i]
            start = i
            count += 1
        if max_bytes is not None:
            used += len(char.encode("utf-8"))
            if used > max_bytes:
                return title[:start]
    return title


def _sanitize_note_filename(title: str, *, suffix: str = "", extension: str = ".md") -> str:
    """Convert a note title to a filename, reserving space for its suffix and extension.

    The note list shows the filename stem as the note title, so the title is
    kept as written: only path separators and control characters are removed
    (clients URL-encode the name),
    whitespace runs become one space, dot runs become one dot (path checks
    reject ".."), edge spaces and dots are trimmed, and the name is capped at the filesystem byte limit.
    """
    safe = _UNSAFE_FILENAME_CHARS.sub("", title)
    safe = re.sub(r"\s+", " ", safe)
    safe = re.sub(r"\.{2,}", ".", safe)
    safe = safe.strip(" .")
    ending = suffix + extension
    max_stem_bytes = _MAX_NOTE_FILENAME_BYTES - len(ending.encode("utf-8"))
    stem = _title_prefix(safe, max_bytes=max_stem_bytes).rstrip(" .") or "note"
    return stem + ending


def _update_markdown_title(content: str, new_title: str) -> str:
    """Replace the first top-level ATX H1 in place, or prepend one."""
    heading = "# " + " ".join(new_title.splitlines()).strip()
    bom = "\ufeff" if content.startswith("\ufeff") else ""
    body = content[len(bom) :]
    for token in _MARKDOWN.parse(body):
        if token.type == "heading_open" and token.level == 0 and token.markup == "#" and token.map:
            # MarkdownIt maps CR, LF and CRLF to source lines. Preserve each original line ending.
            lines = StringIO(body, newline="").readlines()
            index = token.map[0]
            line = lines[index]
            lines[index] = heading + line[len(line.rstrip("\r\n")) :]
            return bom + "".join(lines)
    return f"{bom}{heading}\n\n{body}"


def _get_note_type(file_name: str) -> Literal["html", "markdown"]:
    """Determine note type from file extension."""
    return "markdown" if file_name.lower().endswith(".md") else "html"


def _is_note_file(file_name: str) -> bool:
    """Check if file is a supported note type and not a generated companion."""
    return file_name.lower().endswith(NOTE_EXTENSIONS) and not _is_auxiliary_note_file(file_name)


def _strip_code_fence(content: str) -> str:
    """Remove markdown code fence wrapper if present."""
    match = re.search(r"^```(?:html)?\s*\n(.*?)\n```\s*$", content, re.DOTALL)
    return match.group(1) if match else content


_GOOGLE_FONTS_URL = r"(?:https?:)?//fonts\.(?:googleapis|gstatic)\.com(?![\w.-])"
# Comments and scripts are matched first so that markup quoted inside them stays as written.
_HTML_FONT_TOKEN = re.compile(
    r"(?P<opaque><!--.*?(?:-->|\Z)|<script\b.*?(?:</script\s*>|\Z))"
    r"""|(?P<link><link\b(?:[^<>"']|"[^"]*"|'[^']*')*>)"""
    r"|(?P<style_open><style\b[^<>]*>)(?P<css>.*?)(?P<style_close></style\s*>)",
    re.IGNORECASE | re.DOTALL,
)
_HTML_ATTRIBUTE = re.compile(r"""([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?""")
_GOOGLE_FONTS_HREF = re.compile(rf"\s*{_GOOGLE_FONTS_URL}", re.IGNORECASE)
# A font URL holds semicolons (`wght@400;500`), so the quoted or parenthesised URL is consumed whole.
_GOOGLE_FONTS_IMPORT = re.compile(
    rf"""@import\s+(?:url\(\s*)?(?:"{_GOOGLE_FONTS_URL}[^"]*"|'{_GOOGLE_FONTS_URL}[^']*'|{_GOOGLE_FONTS_URL}[^\s)'"]*)"""
    r"\s*\)?[^;{}<]*;?",
    re.IGNORECASE,
)


def _strip_google_font_token(match: re.Match[str]) -> str:
    if link := match["link"]:
        attributes = _HTML_ATTRIBUTE.finditer(link, len("<link"))
        loads_google_font = any(
            attribute[1].lower() == "href"
            and _GOOGLE_FONTS_HREF.match(attribute[2] or attribute[3] or attribute[4] or "")
            for attribute in attributes
        )
        return "" if loads_google_font else link
    if match["css"] is not None:
        return match["style_open"] + _GOOGLE_FONTS_IMPORT.sub("", match["css"]) + match["style_close"]
    return match[0]


def _strip_google_fonts(content: str) -> str:
    """Remove the Google Fonts `<link>` and `@import` requests of an HTML note; every other byte stays.

    The app ships its fonts and applies them to the displayed note, so stored notes are served without
    the third-party requests they were written with.
    """
    return _HTML_FONT_TOKEN.sub(_strip_google_font_token, content)


def _inject_base_tag(content: str, base_href: str) -> str:
    """Inject <base> tag into HTML content for relative resource loading."""
    if "<head>" in content:
        return content.replace("<head>", f'<head>\n  <base href="{base_href}">', 1)
    if "<html>" in content:
        return content.replace("<html>", f'<html>\n<head><base href="{base_href}"></head>', 1)
    return content


def _read_file_content(
    username: str, task_id: str, file_name: str, byte_limit: int | None = None, *, strict: bool = False
) -> str | None:
    """
    Read file content from S3 or local storage.
    Returns None if file not found. With ``strict``, a failed object-storage read
    raises StorageReadError.

    New path structure:
    - S3: users/{username}/tasks/{task_id}/{file_name}
    - Local: backend/data/users/{username}/tasks/{task_id}/{file_name}
    """
    if _use_object_storage():
        s3 = S3Service()
        key = _get_s3_key_for_task_file(username, task_id, file_name)
        if not key:
            logger.warning(
                "Note storage key computation failed",
                extra={
                    "event_domain": "storage",
                    "event_action": "note_key_compute",
                    "event_outcome": "failure",
                    "fields": {"username": username, "filename": file_name},
                },
            )
            return None
        try:
            obj = s3.s3_client.get_object(Bucket=s3.bucket_name, Key=key)
            data = obj["Body"].read(byte_limit) if byte_limit else obj["Body"].read()
            return data.decode("utf-8", errors="replace")
        except Exception as exc:
            missing = isinstance(exc, ClientError) and exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey")
            if strict and not missing:
                raise StorageReadError(f"Could not read {file_name}; try again later") from exc
            return None

    task_dir = resolve_user_task_folder(username, task_id)
    # Files are directly in the task directory
    file_path = os.path.join(task_dir, file_name)

    if not os.path.isfile(file_path):
        return None

    with open(file_path, encoding="utf-8", newline="") as f:
        return f.read(byte_limit) if byte_limit else f.read()


def _get_file_metadata(username: str, task_id: str, file_name: str, s3_obj: dict | None = None) -> tuple[float, int]:
    """Get file mtime and size from S3 object or local file.

    New path structure: backend/data/users/{username}/tasks/{task_id}/{file_name}
    """
    if s3_obj:
        last_modified = s3_obj.get("last_modified")
        mtime = last_modified.timestamp() if last_modified else 0.0
        return mtime, int(s3_obj.get("size") or 0)

    task_dir = resolve_user_task_folder(username, task_id)
    # Files are directly in the task directory
    file_path = os.path.join(task_dir, file_name)

    stat = os.stat(file_path)
    return stat.st_mtime, stat.st_size


def _build_note_item(username: str, task_id: str, file_name: str, s3_obj: dict | None = None) -> NoteItem:
    """Build NoteItem using filename as display name (no content read needed)."""
    mtime, size = _get_file_metadata(username, task_id, file_name, s3_obj)
    note_type = _get_note_type(file_name)

    # Use filename (without extension) as display name — avoids reading file content on list
    display_name = os.path.splitext(file_name)[0]

    return NoteItem(
        task_id=task_id,
        file_name=file_name,
        mtime=mtime,
        size=size,
        display_name=display_name,
        note_type=note_type,
    )
