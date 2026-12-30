"""Read model-safe text from the document bound to one chat run."""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Iterable
from html import unescape
from typing import Any

from app.document_parsing.task_service import task_manager
from app.notes.note_helpers import _read_file_content
from app.paper_reader import storage_service as paper_storage
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

from .schemas import (
    CurrentDocumentContextItem,
    CurrentDocumentContextRequest,
    CurrentDocumentContextResponse,
)


class CurrentDocumentNotFoundError(LookupError):
    pass


def _query_terms(query: str) -> tuple[str, ...]:
    return tuple(dict.fromkeys(re.findall(r"[\w\u4e00-\u9fff]+", query.lower())))


def _rank_items(
    items: list[CurrentDocumentContextItem],
    query: str,
) -> list[CurrentDocumentContextItem]:
    terms = _query_terms(query)
    if not terms:
        return items
    return sorted(items, key=lambda item: -sum(item.text.lower().count(term) for term in terms))


def _paper_reader_items(
    *,
    username: str,
    request: CurrentDocumentContextRequest,
) -> tuple[list[CurrentDocumentContextItem], None]:
    scope = request.resource_scope
    if not paper_storage.is_paper_reader_document(username, scope.task_id):
        raise CurrentDocumentNotFoundError(scope.task_id)

    items: list[CurrentDocumentContextItem] = []
    if "markdown" in request.sources:
        try:
            markdown = paper_storage.read_document_text_file(username, scope.task_id, "note.md").strip()
        except (FileNotFoundError, UnicodeError, paper_storage.PaperReaderStorageError):
            markdown = ""
        if markdown:
            items.append(
                CurrentDocumentContextItem(
                    source="markdown",
                    label="note.md",
                    text=markdown,
                )
            )

    if "document_json" in request.sources:
        try:
            layout = paper_storage.get_document_mineru_layout(username, scope.task_id)
        except (FileNotFoundError, ValueError, paper_storage.PaperReaderStorageError):
            layout = {"pages": []}
        for page in layout.get("pages", []) if isinstance(layout, dict) else []:
            if not isinstance(page, dict):
                continue
            page_number = int(page.get("pageIndex", 0)) + 1
            for block in page.get("blocks", []):
                if not isinstance(block, dict):
                    continue
                text = " ".join(str(block.get("text") or "").split())
                if not text:
                    continue
                block_id = str(block.get("id") or "") or None
                items.append(
                    CurrentDocumentContextItem(
                        source="document_json",
                        label=f"page {page_number}" + (f", block {block_id}" if block_id else ""),
                        text=text,
                        page=page_number,
                        block_id=block_id,
                    )
                )
    return items, None


def _read_task_asset(task_dir: str, *parts: str) -> str:
    return UniversalFileHandler.read_file(os.path.join(task_dir, *parts), encoding="utf-8") or ""


def _read_note_source(username: str, task_id: str, file_name: str) -> str | None:
    # Read through the note path Vibe Study uses so the note digest matches note_text exactly.
    try:
        return _read_file_content(username, task_id, file_name)
    except (OSError, UnicodeError):
        return None


def _plain_note_text(content: str, file_name: str) -> str:
    if not file_name.lower().endswith(".html"):
        return content.strip()
    text = re.sub(r"<(script|style)\b[^>]*>.*?</\1>", " ", content, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", text)
    return " ".join(unescape(text).split())


def _plain_transcript(content: str) -> str:
    lines = []
    for line in content.splitlines():
        stripped = line.strip()
        if not stripped or stripped == "WEBVTT" or "-->" in stripped or stripped.isdigit():
            continue
        lines.append(stripped)
    return " ".join(lines)


def _image_analysis_items(payload: Any, label_prefix: str) -> list[CurrentDocumentContextItem]:
    entries: Iterable[tuple[Any, Any]]
    if isinstance(payload, dict):
        entries = payload.items()
    elif isinstance(payload, list):
        entries = ((str(index + 1), value) for index, value in enumerate(payload))
    else:
        return []

    items: list[CurrentDocumentContextItem] = []
    for key, value in entries:
        if not isinstance(value, dict):
            continue
        text = next(
            (
                str(value.get(field) or "").strip()
                for field in ("detailed_markdown", "brief_summary", "summary", "description")
                if value.get(field)
            ),
            "",
        )
        if not text:
            continue
        label = str(value.get("timestamp") or key)
        items.append(
            CurrentDocumentContextItem(
                source="image_analysis",
                label=f"{label_prefix} {label}",
                text=text,
            )
        )
    return items


def _task_note_items(
    *,
    username: str,
    clerk_user_id: str,
    request: CurrentDocumentContextRequest,
) -> tuple[list[CurrentDocumentContextItem], str | None]:
    scope = request.resource_scope
    if not task_manager.tasks_exist_for_folder(scope.task_id, clerk_user_id):
        raise CurrentDocumentNotFoundError(scope.task_id)
    task_dir = resolve_user_task_folder(username, scope.task_id)
    items: list[CurrentDocumentContextItem] = []
    note_sha256: str | None = None

    if "markdown" in request.sources:
        raw_note = _read_note_source(username, scope.task_id, scope.file_name)
        if raw_note is not None:
            note_sha256 = hashlib.sha256(raw_note.encode("utf-8")).hexdigest()
            content = _plain_note_text(raw_note, scope.file_name)
            if content:
                items.append(CurrentDocumentContextItem(source="markdown", label=scope.file_name, text=content))

    if "transcript" in request.sources:
        for file_name in ("transcription.vtt", "transcription.txt", "transcription.srt"):
            content = _read_task_asset(task_dir, file_name)
            if content:
                items.append(
                    CurrentDocumentContextItem(
                        source="transcript",
                        label=file_name,
                        text=_plain_transcript(content),
                    )
                )
                break

    if "image_analysis" in request.sources:
        for folder, label in (("slides_img", "slide"), ("frames", "frame")):
            content = _read_task_asset(task_dir, folder, "all_pages.json")
            if not content:
                continue
            try:
                items.extend(_image_analysis_items(json.loads(content), label))
            except json.JSONDecodeError:
                continue
    return items, note_sha256


def read_current_document_context(
    *,
    username: str,
    clerk_user_id: str,
    request: CurrentDocumentContextRequest,
) -> CurrentDocumentContextResponse:
    """Read only the resource selected when this tool invocation was created."""
    if request.resource_scope.kind == "paper_reader" and paper_storage.is_paper_reader_document(
        username, request.resource_scope.task_id
    ):
        raw_items, note_sha256 = _paper_reader_items(username=username, request=request)
    else:
        raw_items, note_sha256 = _task_note_items(
            username=username,
            clerk_user_id=clerk_user_id,
            request=request,
        )

    items = _rank_items(raw_items, request.query)
    sections = [f"[{item.source}] {item.label}\n{item.text.strip()}" for item in items]
    full_text = "\n\n".join(sections)
    start = request.offset
    end = min(start + request.max_chars, len(full_text))
    content = full_text[start:end] if start < len(full_text) else ""
    truncated = end < len(full_text)

    selected: list[CurrentDocumentContextItem] = []
    cursor = 0
    for item, section in zip(items, sections, strict=True):
        section_end = cursor + len(section)
        body_start = cursor + len(f"[{item.source}] {item.label}\n")
        covered_start = max(start, body_start)
        covered_end = min(end, section_end)
        if covered_start < covered_end:
            selected.append(item.model_copy(update={"text": full_text[covered_start:covered_end]}))
        cursor = section_end + 2

    return CurrentDocumentContextResponse(
        content=content,
        items=selected,
        truncated=truncated,
        next_offset=end if truncated else None,
        note_sha256=note_sha256,
    )
