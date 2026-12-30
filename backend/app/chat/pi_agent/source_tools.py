"""Original lecture sources for the chat Agent: slide pages, page images, video frames, transcript.

Every request is bound to one owned document. The reading position in the resource scope
(`current_page`, `current_hash`, `current_time`) anchors the search; `scope` widens it from the
current page or moment to its neighbours and then to the whole lecture.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import TypeVar

from PIL import Image

from app.document_parsing.task_service import task_manager
from app.paper_reader import storage_service as paper_storage
from app.shared.path_helper import UniversalFileHandler
from app.shared.pdf import PdfError, open_pdf
from app.shared.user_paths import resolve_user_task_folder

from .context_tool import CurrentDocumentNotFoundError, _query_terms
from .schemas import (
    DEFAULT_MAX_CHARS,
    CurrentDocumentScope,
    PageImageRequest,
    PageTextRequest,
    SourceImage,
    SourceItem,
    SourceResponse,
    TimeSourceRequest,
    TranscriptRequest,
    VideoFramesRequest,
    timestamp_seconds,
)

MAX_IMAGE_SIDE = 1568
MAX_FRAME_IMAGES = 3
TRANSCRIPT_RADIUS_SECONDS = {"current": 60.0, "neighbors": 180.0}
TRANSCRIPT_CHUNK_SECONDS = 60
NO_PAGE_NOTE = "No current page is known; searched the whole lecture."
NO_TIME_NOTE = "No current video time is known; searched the whole lecture."

_SLIDE_KEY = re.compile(r"^(?:([a-f0-9]{8,64})|page)_(\d+)$")
_FRAME_KEY = re.compile(r"^frame_(\d+)_(\d{2})$")
_VTT_TIME = re.compile(r"(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})")


class SourceRequestError(ValueError):
    """The request cannot be served as asked; the message tells the Agent what to pass instead."""


@dataclass(frozen=True)
class _Page:
    number: int  # 1-based across every deck; slide image `page_{number:03d}.png`
    local_page: int  # page inside its own PDF, as shown on citation pills
    hash: str | None
    text: str

    @property
    def ref(self) -> str | None:
        return f"{self.hash}_{self.local_page:03d}" if self.hash else None

    @property
    def label(self) -> str:
        return f"p.{self.local_page}"


@dataclass(frozen=True)
class _Timed:
    seconds: float
    label: str
    text: str


@dataclass(frozen=True)
class _PageDocument:
    pages: list[_Page]
    read_image: Callable[[_Page], Image.Image | None]


def _is_paper(username: str, scope: CurrentDocumentScope) -> bool:
    return scope.kind == "paper_reader" and paper_storage.is_paper_reader_document(username, scope.task_id)


def _owned_task_dir(username: str, clerk_user_id: str, scope: CurrentDocumentScope) -> str:
    if not task_manager.tasks_exist_for_folder(scope.task_id, clerk_user_id):
        raise CurrentDocumentNotFoundError(scope.task_id)
    return resolve_user_task_folder(username, scope.task_id)


def _read_json(path: str) -> object:
    content = UniversalFileHandler.read_file(path, encoding="utf-8")
    if not content:
        return None
    try:
        return json.loads(content)
    except json.JSONDecodeError:
        return None


def _entry_text(value: object) -> str:
    if not isinstance(value, dict):
        return ""
    for field in ("detailed_markdown", "brief_summary", "summary", "description"):
        if value.get(field):
            return str(value[field]).strip()
    return ""


def _open_image(data: bytes | None) -> Image.Image | None:
    if not data:
        return None
    try:
        return Image.open(io.BytesIO(data))
    except OSError:
        return None


def _pdf_page_count(data: bytes | None) -> int | None:
    if not data:
        return None
    try:
        with open_pdf(data) as document:
            return document.page_count
    except PdfError:
        return None


def _deck_offsets(task_dir: str, decks: dict[str | None, int]) -> dict[str | None, int]:
    """Global page offset of each deck, in slide order (`slides_processor._build_hash_page_mappings`).

    `decks` maps each hash to its highest page seen in all_pages.json; a deck's PDF page count
    wins when readable, so failed slides at the end of a deck keep later decks aligned.
    """
    offsets: dict[str | None, int] = {}
    total = 0
    for hash_id, highest_page in decks.items():
        offsets[hash_id] = total
        count = None
        if hash_id and len(decks) > 1:
            count = _pdf_page_count(UniversalFileHandler.read_bytes(os.path.join(task_dir, f"{hash_id}.pdf")))
        total += count or highest_page
    return offsets


def _lecture_pages(task_dir: str) -> _PageDocument:
    payload = _read_json(os.path.join(task_dir, "slides_img", "all_pages.json"))
    entries: list[tuple[str | None, int, str]] = []
    for key, value in payload.items() if isinstance(payload, dict) else []:
        match = _SLIDE_KEY.match(str(key).lower())
        if match:
            entries.append((match.group(1), int(match.group(2)), _entry_text(value)))

    decks: dict[str | None, int] = {}
    for hash_id, local_page, _text in entries:
        decks[hash_id] = max(decks.get(hash_id, 0), local_page)
    offsets = _deck_offsets(task_dir, decks)
    pages = sorted(
        (
            _Page(number=offsets[hash_id] + local_page, local_page=local_page, hash=hash_id, text=text)
            for hash_id, local_page, text in entries
        ),
        key=lambda page: page.number,
    )

    def read_image(page: _Page) -> Image.Image | None:
        path = os.path.join(task_dir, "slides_img", f"page_{page.number:03d}.png")
        return _open_image(UniversalFileHandler.read_bytes(path))

    return _PageDocument(pages=pages, read_image=read_image)


def _paper_pages(username: str, document_id: str) -> _PageDocument:
    try:
        layout = paper_storage.get_document_mineru_layout(username, document_id)
    except (FileNotFoundError, ValueError, paper_storage.PaperReaderStorageError):
        layout = {"pages": []}
    manifest = paper_storage.get_document_pdf_manifest(username, document_id)
    hash_id, entry = next(iter(manifest.items()), ("", {}))
    hash_id = hash_id.lower() if re.fullmatch(r"[a-fA-F0-9]{8,64}", hash_id) else ""
    pdf_name = str(entry.get("hash_name") or "") if isinstance(entry, dict) else ""

    pdf_bytes: bytes | None = None

    def read_pdf() -> bytes | None:
        nonlocal pdf_bytes
        if pdf_bytes is None and pdf_name:
            try:
                pdf_bytes = paper_storage.read_document_file_bytes(username, document_id, pdf_name)
            except (FileNotFoundError, paper_storage.PaperReaderStorageError):
                pdf_bytes = b""
        return pdf_bytes or None

    page_texts: dict[int, str] = {}
    for page in layout.get("pages", []) if isinstance(layout, dict) else []:
        if not isinstance(page, dict):
            continue
        number = int(page.get("pageIndex", 0)) + 1
        blocks = [
            " ".join(str(block.get("text") or "").split())
            for block in page.get("blocks", [])
            if isinstance(block, dict)
        ]
        page_texts[number] = "\n".join(text for text in blocks if text)
    if not page_texts:
        page_texts = dict.fromkeys(range(1, (_pdf_page_count(read_pdf()) or 0) + 1), "")
    pages = [
        _Page(number=number, local_page=number, hash=hash_id or None, text=page_texts[number])
        for number in sorted(page_texts)
    ]

    def read_image(page: _Page) -> Image.Image | None:
        data = read_pdf()
        if not data:
            return None
        with open_pdf(data) as document:
            if page.number > document.page_count:
                return None
            index = page.number - 1
            zoom = MAX_IMAGE_SIDE / max(document.page_size(index))
            return document.render(index, scale=zoom)

    return _PageDocument(pages=pages, read_image=read_image)


def _page_document(username: str, clerk_user_id: str, scope: CurrentDocumentScope) -> _PageDocument:
    if _is_paper(username, scope):
        return _paper_pages(username, scope.task_id)
    return _lecture_pages(_owned_task_dir(username, clerk_user_id, scope))


def _reading_deck(pages: list[_Page], current_hash: str | None) -> str | None:
    """The deck being read: `current_hash` when the document has it, otherwise the first deck."""
    hashes = [page.hash for page in pages]
    if current_hash and current_hash.lower() in hashes:
        return current_hash.lower()
    return hashes[0] if hashes else None


def _current_page_number(pages: list[_Page], scope: CurrentDocumentScope) -> int | None:
    if scope.current_page is None:
        return None
    deck = _reading_deck(pages, scope.current_hash)
    return next(
        (page.number for page in pages if page.hash == deck and page.local_page == scope.current_page),
        None,
    )


def _select_pages(
    pages: list[_Page],
    *,
    current: int | None,
    scope: str,
    explicit: list[int] | None,
    current_hash: str | None,
) -> list[_Page]:
    if explicit:
        # Explicit pages are the p.N numbers of the deck being read.
        deck = _reading_deck(pages, current_hash)
        wanted = set(explicit)
        return [page for page in pages if page.hash == deck and page.local_page in wanted]
    if current is None or scope == "lecture":
        return pages
    radius = 0 if scope == "current" else 1
    return [page for page in pages if abs(page.number - current) <= radius]


_T = TypeVar("_T")


def _rank(items: list[_T], text_of: Callable[[_T], str], query: str) -> list[_T]:
    terms = _query_terms(query)
    if not terms:
        return items
    return sorted(items, key=lambda item: -sum(text_of(item).lower().count(term) for term in terms))


def _render(sections: list[tuple[str, SourceItem]], max_chars: int, note: str = "") -> SourceResponse:
    rendered = [note] if note else []
    used = len(note)
    selected: list[SourceItem] = []
    truncated = False
    for header, item in sections:
        section = f"{header}\n{item.text.strip()}"
        remaining = max_chars - used
        if remaining <= len(header):
            truncated = True
            break
        if len(section) > remaining:
            section = section[:remaining].rstrip()
            truncated = True
        rendered.append(section)
        selected.append(item.model_copy(update={"text": section.split("\n", 1)[-1]}))
        used += len(section)
        if truncated:
            break
    return SourceResponse(content="\n\n".join(rendered), items=selected, truncated=truncated)


def _page_header(page: _Page) -> str:
    return f"[{page.label}] cite as *slides-[{page.ref}]" if page.ref else f"[{page.label}]"


def _page_item(page: _Page, text: str) -> SourceItem:
    return SourceItem(label=page.label, text=text, page=page.local_page, ref=page.ref)


def _jpeg_base64(image: Image.Image) -> str:
    image = image.convert("RGB")
    image.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=80)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def read_page_text(*, username: str, clerk_user_id: str, request: PageTextRequest) -> SourceResponse:
    document = _page_document(username, clerk_user_id, request.resource_scope)
    if not document.pages:
        return SourceResponse(content="This document has no slide or PDF pages; use the transcript or video frames.")
    current = _current_page_number(document.pages, request.resource_scope)
    selected = _select_pages(
        document.pages,
        current=current,
        scope=request.scope,
        explicit=request.pages,
        current_hash=request.resource_scope.current_hash,
    )
    note = NO_PAGE_NOTE if current is None and not request.pages and request.scope != "lecture" else ""
    if request.scope == "lecture" or note:
        selected = _rank(selected, lambda page: page.text, request.query)
    return _render(
        [(_page_header(page), _page_item(page, page.text or "(no text recognised on this page)")) for page in selected],
        request.max_chars,
        note,
    )


def read_page_images(*, username: str, clerk_user_id: str, request: PageImageRequest) -> SourceResponse:
    document = _page_document(username, clerk_user_id, request.resource_scope)
    current = _current_page_number(document.pages, request.resource_scope)
    if current is None and not request.pages:
        raise SourceRequestError("No current page is known; pass explicit pages (find them with get_page_text).")
    selected = _select_pages(
        document.pages,
        current=current,
        scope=request.scope,
        explicit=request.pages,
        current_hash=request.resource_scope.current_hash,
    )
    if not selected:
        raise SourceRequestError("Requested pages do not exist in the deck being read.")

    images: list[SourceImage] = []
    lines: list[str] = []
    for page in selected:
        image = document.read_image(page)
        if image is None:
            lines.append(f"{_page_header(page)}: image unavailable")
            continue
        images.append(
            SourceImage(
                label=page.label, mime_type="image/jpeg", data=_jpeg_base64(image), page=page.local_page, ref=page.ref
            )
        )
        lines.append(f"{_page_header(page)}: image attached")
    return SourceResponse(
        content="\n".join(lines),
        items=[_page_item(page, "") for page in selected],
        images=images,
    )


def _clock(seconds: float) -> str:
    whole = int(seconds)
    return f"{whole // 60:02d}:{whole % 60:02d}"


def _time_window(request: TimeSourceRequest, radius: dict[str, float]) -> tuple[float, float] | None:
    if request.start or request.end:
        return (
            timestamp_seconds(request.start) if request.start else 0.0,
            timestamp_seconds(request.end) if request.end else float("inf"),
        )
    current = request.resource_scope.current_time
    if current is None or request.scope == "lecture":
        return None
    return (current - radius[request.scope], current + radius[request.scope])


def _no_time_note(request: TimeSourceRequest) -> str:
    if request.start or request.end or request.scope == "lecture":
        return ""
    return NO_TIME_NOTE if request.resource_scope.current_time is None else ""


def _frames(task_dir: str) -> list[_Timed]:
    payload = _read_json(os.path.join(task_dir, "frames", "all_pages.json"))
    frames: list[_Timed] = []
    for key, value in payload.items() if isinstance(payload, dict) else []:
        match = _FRAME_KEY.match(str(key))
        if not match:
            continue
        minutes, seconds = int(match.group(1)), int(match.group(2))
        frames.append(
            _Timed(seconds=minutes * 60.0 + seconds, label=f"{minutes:02d}:{seconds:02d}", text=_entry_text(value))
        )
    return sorted(frames, key=lambda frame: frame.seconds)


def read_video_frames(*, username: str, clerk_user_id: str, request: VideoFramesRequest) -> SourceResponse:
    task_dir = _owned_task_dir(username, clerk_user_id, request.resource_scope)
    frames = _frames(task_dir)
    if not frames:
        return SourceResponse(content="This lecture has no video frames.")
    note = _no_time_note(request)
    if request.start or request.end:
        low, high = _time_window(request, {}) or (0.0, float("inf"))
        selected = [frame for frame in frames if low <= frame.seconds <= high]
    elif (current_time := request.resource_scope.current_time) is not None and request.scope != "lecture":
        nearest = min(range(len(frames)), key=lambda index: abs(frames[index].seconds - current_time))
        radius = 0 if request.scope == "current" else 1
        selected = frames[max(0, nearest - radius) : nearest + radius + 1]
    else:
        selected = _rank(frames, lambda frame: frame.text, request.query)

    response = _render(
        [
            (
                f"[{frame.label}] cite as *frames-[{frame.label}]",
                SourceItem(label=frame.label, text=frame.text, time=frame.seconds),
            )
            for frame in selected
        ],
        DEFAULT_MAX_CHARS,
        note,
    )
    if request.include_images:
        for frame in selected[:MAX_FRAME_IMAGES]:
            path = os.path.join(task_dir, "frames", f"frame_{frame.label.replace(':', '_')}.jpg")
            image = _open_image(UniversalFileHandler.read_bytes(path))
            if image is not None:
                response.images.append(
                    SourceImage(label=frame.label, mime_type="image/jpeg", data=_jpeg_base64(image), time=frame.seconds)
                )
    return response


def _transcript_segments(task_dir: str) -> list[tuple[float, float, str]]:
    for file_name in ("transcription.vtt", "transcription.txt", "transcription.srt"):
        content = UniversalFileHandler.read_file(os.path.join(task_dir, file_name), encoding="utf-8")
        if not content:
            continue
        try:
            payload = json.loads(content)
        except json.JSONDecodeError:
            payload = None
        if isinstance(payload, dict):
            segments = [
                (float(item.get("start") or 0), float(item.get("end") or 0), str(item.get("text") or "").strip())
                for item in payload.get("segments") or []
                if isinstance(item, dict)
            ]
            return segments or [(0.0, 0.0, str(payload.get("text") or "").strip())]
        return _cue_segments(content)
    return []


def _cue_seconds(match: re.Match[str]) -> float:
    hours, minutes, seconds, fraction = match.groups()
    return int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds) + int(fraction) / 10 ** len(fraction)


def _cue_segments(content: str) -> list[tuple[float, float, str]]:
    segments: list[tuple[float, float, str]] = []
    plain: list[str] = []
    for block in re.split(r"\n\s*\n", content.strip()):
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        timing = next((index for index, line in enumerate(lines) if "-->" in line), None)
        if timing is None:
            plain.extend(line for line in lines if line != "WEBVTT" and not line.isdigit())
            continue
        times = list(_VTT_TIME.finditer(lines[timing]))
        if len(times) < 2:
            continue
        segments.append((_cue_seconds(times[0]), _cue_seconds(times[1]), " ".join(lines[timing + 1 :])))
    if segments:
        return segments
    return [(0.0, 0.0, " ".join(plain))] if plain else []


def read_transcript(*, username: str, clerk_user_id: str, request: TranscriptRequest) -> SourceResponse:
    task_dir = _owned_task_dir(username, clerk_user_id, request.resource_scope)
    segments = _transcript_segments(task_dir)
    if not segments:
        return SourceResponse(content="This lecture has no transcript.")
    window = _time_window(request, TRANSCRIPT_RADIUS_SECONDS)
    if window:
        segments = [segment for segment in segments if segment[1] >= window[0] and segment[0] <= window[1]]

    chunks: dict[int, list[tuple[float, float, str]]] = {}
    for segment in segments:
        chunks.setdefault(int(segment[0] // TRANSCRIPT_CHUNK_SECONDS), []).append(segment)
    timed = [
        _Timed(
            seconds=parts[0][0],
            label=f"{_clock(parts[0][0])}–{_clock(parts[-1][1])}",
            text=" ".join(text for _start, _end, text in parts if text),
        )
        for _key, parts in sorted(chunks.items())
    ]
    if window is None:
        timed = _rank(timed, lambda chunk: chunk.text, request.query)
    return _render(
        [
            (f"[transcript {chunk.label}]", SourceItem(label=chunk.label, text=chunk.text, time=chunk.seconds))
            for chunk in timed
        ],
        request.max_chars,
        _no_time_note(request),
    )
