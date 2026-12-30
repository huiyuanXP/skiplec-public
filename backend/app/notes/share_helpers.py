"""
Helpers for public note sharing and import flows.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable
from datetime import datetime, timezone
from html import escape
from typing import Any
from uuid import uuid4

from fastapi import HTTPException
from sqlmodel import Session, col, select

from app.core.db_models import AuthUser, NoteFolder, TaskJob
from app.kernel.artifacts import pin_source_references, workspace_for_task_folder
from app.notes.note_helpers import (
    _is_note_file,
    _read_file_content,
    _sanitize_note_filename,
    _use_object_storage,
    sanitize_note_display_name,
)
from app.shared.document_ownership import paper_document_ids
from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_key
from app.shared.pdf_manifest import pdf_hash_for_name, read_pdf_manifest
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_tasks_dir, resolve_user_task_folder

logger = get_logger(__name__)

SHARED_FOLDER_NAME = "Shared Notes"
SHARED_MEDIA_PLACEHOLDER = "> Locked media: Log in to save this note, then connect your own PDF. Video uploads are temporarily unavailable.\n"
SHARED_PDF_PLACEHOLDER = "[PDF reference hidden. Log in and upload your own PDF to view this reference.]"
SHARED_MEDIA_PROMPT = "Upload your own file to restore this reference."
SHARED_PDF_PROMPT = "Upload your own PDF to restore this page reference."


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def is_share_expired(expires_at: datetime | None) -> bool:
    return expires_at is not None and expires_at <= utc_now()


def get_note_owner_username(session: Session, clerk_user_id: str) -> str | None:
    user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_user_id)).first()
    return user.username if user else None


def _is_selectable_note_file(file_name: str) -> bool:
    return (
        not file_name.startswith(".")
        and "/" not in file_name
        and "\\" not in file_name
        and _is_note_file(file_name)
    )


def _note_file_priority(file_name: str) -> int:
    return 0 if file_name.lower().endswith(".md") else 1


def _s3_object_mtime(obj: dict[str, object]) -> float:
    mtime = obj.get("last_modified")
    if isinstance(mtime, datetime):
        return mtime.timestamp()
    if isinstance(mtime, (int, float)):
        return float(mtime)
    return 0.0


def _list_note_objects_strict(s3: S3Service, prefix: str) -> list[dict[str, Any]]:
    try:
        return s3.list_files_strict(prefix=prefix)
    except Exception as exc:
        logger.warning("Failed to list note files for prefix %s", prefix, exc_info=True)
        raise HTTPException(status_code=503, detail="Note files are temporarily unavailable") from exc


def _note_file_candidate(file_name: str, mtime: float) -> tuple[int, float, str]:
    return (_note_file_priority(file_name), -mtime, file_name)


def _s3_candidate(obj: dict[str, object], file_name: str) -> tuple[int, float, str]:
    return _note_file_candidate(file_name, _s3_object_mtime(obj))


def _local_note_candidates(task_dir: str) -> list[tuple[int, float, str]]:
    if not os.path.isdir(task_dir):
        return []
    try:
        file_names = os.listdir(task_dir)
    except OSError:
        logger.warning("Failed to list note files in %s", task_dir, exc_info=True)
        return []
    candidates: list[tuple[int, float, str]] = []
    for file_name in file_names:
        if not _is_selectable_note_file(file_name):
            continue
        file_path = os.path.join(task_dir, file_name)
        if not os.path.isfile(file_path):
            continue
        try:
            mtime = os.path.getmtime(file_path)
        except OSError:
            mtime = 0.0
        candidates.append(_note_file_candidate(file_name, mtime))
    return candidates


def _selected_note_metadata(
    candidates: Iterable[tuple[int, float, str]],
) -> tuple[str, str] | None:
    selected_candidates = list(candidates)
    if not selected_candidates:
        return None
    _, _, selected = min(selected_candidates)
    note_type = "markdown" if selected.lower().endswith(".md") else "html"
    return selected, note_type


def _note_title(file_name: str) -> str:
    return os.path.splitext(file_name)[0]


def find_note_file_metadata(username: str, task_id: str) -> tuple[str, str] | None:
    """Return (file_name, note_type) for the current visible note without reading content."""
    if task_id in paper_document_ids(username):
        return None
    if _use_object_storage():
        s3 = S3Service()
        prefix = f"users/{username}/tasks/{task_id}/"
        candidates: list[tuple[int, float, str]] = []
        for obj in _list_note_objects_strict(s3, prefix):
            key = obj.get("name") or ""
            if not key.startswith(prefix):
                continue
            file_name = key[len(prefix) :]
            if not _is_selectable_note_file(file_name):
                continue
            candidates.append(_s3_candidate(obj, file_name))
        return _selected_note_metadata(candidates)
    return _selected_note_metadata(_local_note_candidates(resolve_user_task_folder(username, task_id)))


def find_note_metadata_for_tasks(
    username: str, task_ids: Iterable[str]
) -> dict[str, tuple[str, str]]:
    """Return selected file metadata for several tasks with the public-read selection rule.

    Object storage is listed once under the user's tasks prefix, so a share list does not
    issue one S3 round trip per share.
    """
    requested = {task_id for task_id in task_ids if task_id}
    if not requested:
        return {}
    allowed = requested - paper_document_ids(username)
    if not allowed:
        return {}
    if _use_object_storage():
        s3 = S3Service()
        prefix = f"users/{username}/tasks/"
        grouped: dict[str, list[tuple[int, float, str]]] = {}
        for obj in _list_note_objects_strict(s3, prefix):
            key = obj.get("name") or ""
            if not key.startswith(prefix):
                continue
            task_id, separator, file_name = key[len(prefix) :].partition("/")
            if not separator or task_id not in allowed:
                continue
            if not _is_selectable_note_file(file_name):
                continue
            grouped.setdefault(task_id, []).append(_s3_candidate(obj, file_name))
        selected: dict[str, tuple[str, str]] = {}
        for task_id, candidates in grouped.items():
            metadata = _selected_note_metadata(candidates)
            if metadata is not None:
                selected[task_id] = metadata
        return selected
    selected = {}
    for task_id in allowed:
        metadata = _selected_note_metadata(
            _local_note_candidates(resolve_user_task_folder(username, task_id))
        )
        if metadata is not None:
            selected[task_id] = metadata
    return selected


def find_note_titles(username: str, task_ids: Iterable[str]) -> dict[str, str]:
    """Return note titles for several tasks using the same file selection as public reads."""
    return {
        task_id: _note_title(file_name)
        for task_id, (file_name, _) in find_note_metadata_for_tasks(username, task_ids).items()
    }


def find_note_title(username: str, task_id: str) -> str | None:
    """Return the note title from the selected file metadata without reading content."""
    metadata = find_note_file_metadata(username, task_id)
    if metadata is None:
        return None
    return _note_title(metadata[0])


def find_note_file(username: str, task_id: str, *, strict: bool = False) -> tuple[str, str, str] | None:
    """Return (file_name, note_type, content) for the selected note file."""
    metadata = find_note_file_metadata(username, task_id)
    if metadata is None:
        return None
    file_name, note_type = metadata
    content = _read_file_content(username, task_id, file_name, strict=strict)
    if content is None:
        return None
    return file_name, note_type, content


def sanitize_shared_markdown(content: str) -> str:
    sanitized = re.sub(r"!\[[^\]]*]\((?!https?:\/\/|data:)[^)]+\)", SHARED_MEDIA_PLACEHOLDER, content)
    sanitized = re.sub(
        r"<span[^>]*data-citation[^>]*>.*?</span>",
        SHARED_PDF_PLACEHOLDER,
        sanitized,
        flags=re.IGNORECASE | re.DOTALL,
    )
    sanitized = re.sub(
        r"<img[^>]*src=[\"']?(?:[^\"'>]+)[\"']?[^>]*>",
        SHARED_MEDIA_PLACEHOLDER,
        sanitized,
        flags=re.IGNORECASE,
    )
    sanitized = re.sub(
        r"\n{3,}",
        "\n\n",
        sanitized,
    )
    return sanitized.strip()


def sanitize_shared_html(content: str) -> str:
    media_placeholder = (
        '<div class="shared-note-placeholder" data-shared-media="true">'
        'Log in to save this note, then connect your own PDF. Video uploads are temporarily unavailable.'
        "</div>"
    )
    pdf_placeholder = (
        '<span class="shared-note-inline-placeholder" data-shared-pdf="true">'
        "PDF reference hidden. Log in and upload your own PDF to view this reference."
        "</span>"
    )

    sanitized = re.sub(
        r"<script\b[^<]*(?:(?!</script>)<[^<]*)*</script>",
        "",
        content,
        flags=re.IGNORECASE,
    )
    sanitized = re.sub(r"<img\b[^>]*>", media_placeholder, sanitized, flags=re.IGNORECASE)
    sanitized = re.sub(r"<video\b[^>]*>.*?</video>", media_placeholder, sanitized, flags=re.IGNORECASE | re.DOTALL)
    sanitized = re.sub(
        r"<span[^>]*data-citation[^>]*>.*?</span>",
        pdf_placeholder,
        sanitized,
        flags=re.IGNORECASE | re.DOTALL,
    )
    return sanitized


def _extract_page_value(fragment: str) -> str:
    match = re.search(r'data-page="(\d+)"', fragment)
    return match.group(1) if match else "1"


def _media_kind_from_path(source_path: str) -> str:
    normalized = source_path.lower()
    if normalized.startswith("frames/"):
        return "video"
    return "pdf"


def transform_import_markdown(content: str) -> str:
    def replace_citation(match: re.Match[str]) -> str:
        page = _extract_page_value(match.group(0))
        return (
            f'<span data-shared-citation-placeholder="" data-page="{page}" data-label="p.{page}">'
            f"{SHARED_PDF_PROMPT}"
            "</span>"
        )

    def replace_markdown_image(match: re.Match[str]) -> str:
        alt = (match.group(1) or "").strip() or "Shared media"
        source_path = match.group(2).strip()
        kind = _media_kind_from_path(source_path)
        prompt = "Video restoration is temporarily unavailable." if kind == "video" else "Upload your own PDF to restore this image."
        return (
            f'<div data-shared-media-placeholder="" data-kind="{kind}" data-source-path="{escape(source_path)}" '
            f'data-alt="{escape(alt)}">{prompt}</div>'
        )

    def replace_html_image(match: re.Match[str]) -> str:
        source_path = match.group(1).strip()
        kind = _media_kind_from_path(source_path)
        prompt = "Video restoration is temporarily unavailable." if kind == "video" else "Upload your own PDF to restore this image."
        return (
            f'<div data-shared-media-placeholder="" data-kind="{kind}" data-source-path="{escape(source_path)}" '
            f'data-alt="Shared media">{prompt}</div>'
        )

    transformed = re.sub(
        r"<span[^>]*data-citation[^>]*>.*?</span>",
        replace_citation,
        content,
        flags=re.IGNORECASE | re.DOTALL,
    )
    transformed = re.sub(r"!\[([^\]]*)\]\((?!https?:\/\/|data:)([^)]+)\)", replace_markdown_image, transformed)
    transformed = re.sub(
        r'<img[^>]*src=["\'](?!https?:\/\/|data:)([^"\']+)["\'][^>]*>',
        replace_html_image,
        transformed,
        flags=re.IGNORECASE,
    )
    return transformed


def transform_import_html(content: str) -> str:
    def replace_citation(match: re.Match[str]) -> str:
        page = _extract_page_value(match.group(0))
        return (
            f'<span class="shared-note-inline-placeholder" data-shared-citation-placeholder="" '
            f'data-page="{page}" data-label="p.{page}">{SHARED_PDF_PROMPT}</span>'
        )

    def replace_image(match: re.Match[str]) -> str:
        source_path = match.group(1).strip()
        kind = _media_kind_from_path(source_path)
        prompt = "Video restoration is temporarily unavailable." if kind == "video" else "Upload your own PDF to restore this image."
        return (
            f'<div class="shared-note-placeholder" data-shared-media-placeholder="" '
            f'data-kind="{kind}" data-source-path="{escape(source_path)}">{prompt}</div>'
        )

    transformed = re.sub(
        r"<span[^>]*data-citation[^>]*>.*?</span>",
        replace_citation,
        content,
        flags=re.IGNORECASE | re.DOTALL,
    )
    transformed = re.sub(
        r'<img[^>]*src=["\'](?!https?:\/\/|data:)([^"\']+)["\'][^>]*>',
        replace_image,
        transformed,
        flags=re.IGNORECASE,
    )
    transformed = re.sub(
        r"<video\b[^>]*>.*?</video>",
        '<div class="shared-note-placeholder" data-shared-media-placeholder="" data-kind="video">Video restoration is temporarily unavailable.</div>',
        transformed,
        flags=re.IGNORECASE | re.DOTALL,
    )
    return transformed


def sanitize_for_import(content: str, note_type: str, title: str) -> tuple[str, str]:
    if note_type == "html":
        body = transform_import_html(content)
        safe_title = escape(title)
        if "<title" not in body.lower():
            body = f"<h1>{safe_title}</h1>\n{body}"
        return body, "html"

    transformed = transform_import_markdown(content)
    if not re.search(r"^#\s+.+$", transformed, flags=re.MULTILINE):
        transformed = f"# {title}\n\n{transformed}"
    return transformed, "markdown"


def ensure_shared_folder(session: Session, clerk_user_id: str) -> NoteFolder:
    folder = session.exec(
        select(NoteFolder).where(
            NoteFolder.clerk_user_id == clerk_user_id,
            NoteFolder.name == SHARED_FOLDER_NAME,
            NoteFolder.kind == "note",
            col(NoteFolder.deleted_at).is_(None),
        )
    ).first()
    if folder:
        return folder

    max_order = session.exec(
        select(NoteFolder.sort_order).where(
            NoteFolder.clerk_user_id == clerk_user_id,
            NoteFolder.kind == "note",
        )
    ).all()
    next_order = (max(max_order) + 1) if max_order else 0

    folder = NoteFolder(
        clerk_user_id=clerk_user_id,
        name=SHARED_FOLDER_NAME,
        sort_order=next_order,
        is_collapsed=False,
    )
    session.add(folder)
    session.flush()
    return folder


def generate_import_task_id() -> str:
    return f"shared-{uuid4().hex[:12]}"


def ensure_task_dir(username: str, task_id: str) -> None:
    if _use_object_storage():
        return
    task_root = get_user_tasks_dir(username)
    os.makedirs(task_root, exist_ok=True)
    os.makedirs(resolve_user_task_folder(username, task_id), exist_ok=True)


def save_imported_note(username: str, task_id: str, file_name: str, content: str) -> None:
    from app.notes import note_store

    ensure_task_dir(username, task_id)
    note_store.save_note(username, task_id, content, source="import", file_name=file_name)


def task_file_exists(username: str, task_id: str, relative_path: str) -> bool:
    if _use_object_storage():
        s3 = S3Service()
        return s3.object_exists(f"users/{username}/tasks/{task_id}/{relative_path}")
    task_dir = resolve_user_task_folder(username, task_id)
    return os.path.isfile(os.path.join(task_dir, relative_path))


def attach_shared_pdf_file(
    username: str,
    task_id: str,
    source_key: str,
    original_name: str,
) -> tuple[str, str, dict[str, dict]]:
    """Attach an already-uploaded PDF to an imported note without parsing it."""
    s3 = S3Service()
    metadata = s3.get_object_metadata(source_key)
    if not metadata:
        raise FileNotFoundError("Uploaded PDF not found")
    if int(metadata.get("size") or 0) < 5:
        raise ValueError("Uploaded file is not a valid PDF")

    try:
        response = s3.s3_client.get_object(
            Bucket=s3.bucket_name,
            Key=source_key,
            Range="bytes=0-4",
        )
        body = response["Body"]
        header = body.read(5)
        close = getattr(body, "close", None)
        if callable(close):
            close()
    except Exception as exc:
        logger.warning("Failed to validate uploaded shared PDF %s", source_key, exc_info=True)
        raise RuntimeError("Failed to validate uploaded PDF") from exc

    if header != b"%PDF-":
        raise ValueError("Uploaded file is not a valid PDF")

    pdf_hash = pdf_hash_for_name(original_name)
    hash_name = f"{pdf_hash}.pdf"
    hash_key = build_s3_key(username, task_id, hash_name)
    manifest = {
        pdf_hash: {
            "original_name": original_name,
            "hash_name": hash_name,
            "pages": 0,
        }
    }

    folder = resolve_user_task_folder(username, task_id)
    pin_source_references(workspace_for_task_folder(folder), hash_name)
    try:
        s3.s3_client.copy_object(
            Bucket=s3.bucket_name,
            CopySource={"Bucket": s3.bucket_name, "Key": source_key},
            Key=hash_key,
            ContentType="application/pdf",
            MetadataDirective="REPLACE",
        )
    except Exception as exc:
        logger.warning("Failed to attach shared PDF %s", source_key, exc_info=True)
        raise RuntimeError("Failed to store uploaded PDF") from exc

    manifest_key = build_s3_key(username, task_id, "pdf_manifest.json")
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    try:
        manifest_written = s3.put_object_bytes(
            manifest_key,
            manifest_bytes,
            content_type="application/json",
        )
    except Exception:
        manifest_written = False
        logger.warning("Failed to write shared PDF manifest %s", manifest_key, exc_info=True)

    if not manifest_written:
        s3.delete_file(hash_key)
        raise RuntimeError("Failed to store PDF manifest")

    return pdf_hash, hash_name, manifest


def _replacement_image_markup(note_type: str, path: str, alt: str) -> str:
    if note_type == "html":
        return f'<img src="{escape(path)}" alt="{escape(alt)}" class="w-full rounded-lg shadow-md my-6" />'
    return f'![{alt}]({path})'


def rebuild_shared_media_references(
    username: str,
    task_id: str,
    note_type: str,
    content: str,
    manifest_override: dict[str, dict] | None = None,
) -> tuple[str, dict[str, int]]:
    manifest = manifest_override
    if manifest is None:
        manifest = read_pdf_manifest(resolve_user_task_folder(username, task_id))
    restored = {"citations": 0, "media": 0}

    def replace_citation(match: re.Match[str]) -> str:
        page = int(match.group(1))
        for hash_id, info in manifest.items():
            pages = int(info.get("pages") or 0)
            if pages <= 0 or page <= pages:
                restored["citations"] += 1
                return f'<span data-citation="" data-hash="{hash_id}" data-page="{page}" data-label="p.{page}"></span>'
        return match.group(0)

    def replace_media(match: re.Match[str]) -> str:
        kind = match.group("kind")
        path = match.group("path")
        alt = match.group("alt") or "Shared media"
        if kind == "pdf" and not path.startswith("slides_img/"):
            path = "slides_img/" + path.split("/")[-1]
        if task_file_exists(username, task_id, path):
            restored["media"] += 1
            return _replacement_image_markup(note_type, path, alt)
        return match.group(0)

    rebuilt = re.sub(
        r'<span[^>]*data-shared-citation-placeholder=""[^>]*data-page="(\d+)"[^>]*>.*?</span>',
        replace_citation,
        content,
        flags=re.IGNORECASE | re.DOTALL,
    )
    rebuilt = re.sub(
        r'<div[^>]*data-shared-media-placeholder=""[^>]*data-kind="(?P<kind>[^"]+)"[^>]*data-source-path="(?P<path>[^"]+)"(?:[^>]*data-alt="(?P<alt>[^"]*)")?[^>]*>.*?</div>',
        replace_media,
        rebuilt,
        flags=re.IGNORECASE | re.DOTALL,
    )
    return rebuilt, restored


def build_imported_task(
    session: Session,
    clerk_user_id: str,
    username: str,
    source_task_id: str,
    title: str,
    file_name: str,
    content: str,
) -> TaskJob:
    existing = session.exec(
        select(TaskJob).where(
            TaskJob.clerk_user_id == clerk_user_id,
            TaskJob.shared_source_task_id == source_task_id,
        )
    ).first()
    if existing:
        return existing

    folder = ensure_shared_folder(session, clerk_user_id)
    task_id = generate_import_task_id()
    save_imported_note(username, task_id, file_name, content)

    task = TaskJob(
        id=task_id,
        clerk_user_id=clerk_user_id,
        type="shared_note",
        status="completed",
        short_id=task_id,
        display_name=sanitize_note_display_name(title),
        folder_id=folder.id,
        shared_source_task_id=source_task_id,
        note_sort_order=0,
        result={"imported_from_share": source_task_id},
    )
    session.add(task)
    session.flush()
    return task


def imported_file_name(title: str, note_type: str) -> str:
    if note_type == "html":
        base = _sanitize_note_filename(title)
        return f"{os.path.splitext(base)[0]}.html"
    return _sanitize_note_filename(title)
