"""Chat attachment validation, storage and text/image extraction."""

from __future__ import annotations

import base64
import io
import json
import os
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from app.chat.schemas import ChatAttachment, ChatAttachmentKind
from app.shared.file_saver import sanitize_filename
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.pdf import PdfError, open_pdf
from app.shared.user_paths import get_user_app_path

logger = get_logger(__name__)

MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_PDF_PAGES = 50
MAX_ATTACHMENT_TEXT_CHARS = 20000
MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_ATTACHMENT_TEXT_CHARS = 60_000
ORPHAN_ATTACHMENT_AGE_SECONDS = 24 * 60 * 60
ORPHAN_REFERENCE_BATCH_SIZE = 200
IMAGE_REJECTION_MESSAGE = (
    "This model cannot read image attachments. Choose a vision-capable model or remove the images, then try again."
)

_ATTACHMENT_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CONTROL_PATTERN = re.compile(r"[\x00-\x1f\x7f]+")
_WHITESPACE_PATTERN = re.compile(r"\s+")

# Extension -> (canonical mime type, attachment kind)
_EXTENSION_SPECS: dict[str, tuple[str, ChatAttachmentKind]] = {
    ".png": ("image/png", "image"),
    ".jpg": ("image/jpeg", "image"),
    ".jpeg": ("image/jpeg", "image"),
    ".webp": ("image/webp", "image"),
    ".txt": ("text/plain", "text"),
    ".md": ("text/markdown", "text"),
    ".csv": ("text/csv", "text"),
    ".json": ("application/json", "text"),
    ".pdf": ("application/pdf", "pdf"),
}

_TEXT_ONLY_MODEL_MARKERS = (
    "gpt-3.5",
    "text-",
    "text-davinci",
    "deepseek-chat",
    "deepseek-reasoner",
    "o1-mini",
    "o1-preview",
)
_MODEL_ID_DELIMITERS = "/:-"


class AttachmentValidationError(ValueError):
    """An uploaded attachment failed validation; routes map it to `status_code`."""

    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


class AttachmentTooLargeError(AttachmentValidationError):
    def __init__(self, detail: str = "Attachment is too large") -> None:
        super().__init__(detail, status_code=413)


class AttachmentNotFoundError(AttachmentValidationError):
    def __init__(self, detail: str = "Attachment not found") -> None:
        super().__init__(detail, status_code=404)


class AttachmentStorageError(RuntimeError):
    """Attachment bytes could not be written to user storage."""


@dataclass(frozen=True)
class LoadedAttachment:
    """An attachment owned by the caller with its extracted text and storage path."""

    attachment: ChatAttachment
    text: str | None
    path: str
    data: bytes | None = None
    text_truncated: bool = False

    @property
    def id(self) -> str:
        return self.attachment.id

    @property
    def name(self) -> str:
        return self.attachment.name

    @property
    def kind(self) -> str:
        return self.attachment.kind

    @property
    def mime_type(self) -> str:
        return self.attachment.mime_type

    @property
    def size(self) -> int:
        return self.attachment.size


@dataclass
class _OrphanCandidate:
    """One listed attachment with the modification times already available from listing."""

    clerk_user_id: str
    username: str
    attachment_id: str
    files: list[tuple[str, float | None]]
    latest_known: float | None
    needs_confirmation: bool


def sanitize_attachment_name(filename: str) -> str:
    """Return one safe display/file name segment derived from a client filename."""
    base = (filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    if not base or base in {".", ".."}:
        return "attachment"
    base = sanitize_filename(base)
    base = _CONTROL_PATTERN.sub("", base)
    base = base.replace('"', "_")
    base = _WHITESPACE_PATTERN.sub(" ", base).strip()
    if not base or base in {".", ".."}:
        return "attachment"
    if len(base) > 200:
        root, ext = os.path.splitext(base)
        if ext and len(ext) < 40:
            base = root[: 200 - len(ext)] + ext
        else:
            base = base[:200]
    return base or "attachment"


def _extension_spec(name: str) -> tuple[str, str, ChatAttachmentKind]:
    extension = os.path.splitext(name)[1].lower()
    spec = _EXTENSION_SPECS.get(extension)
    if spec is None:
        raise AttachmentValidationError("Unsupported attachment type")
    return extension, spec[0], spec[1]


def _extract_pdf_text(
    data: bytes,
    *,
    max_pages: int = MAX_PDF_PAGES,
    max_chars: int = MAX_ATTACHMENT_TEXT_CHARS,
) -> tuple[str, bool]:
    """Extract bounded text from a PDF and whether any pages or characters were dropped."""
    try:
        with open_pdf(data) as document:
            truncated = document.page_count > max_pages
            parts: list[str] = []
            total = 0
            for index in range(min(document.page_count, max_pages)):
                text = document.text(index)
                if not text.strip():
                    continue
                remaining = max_chars - total
                if remaining <= 0:
                    truncated = True
                    break
                if len(text) > remaining:
                    text = text[:remaining]
                    truncated = True
                parts.append(text)
                total += len(text)
                if total >= max_chars:
                    truncated = truncated or index < min(document.page_count, max_pages) - 1
                    break
            return "\n\n".join(parts).strip()[:max_chars], truncated
    except PdfError as exc:
        raise AttachmentValidationError("Invalid PDF file") from exc


def extract_pdf_text(
    data: bytes,
    *,
    max_pages: int = MAX_PDF_PAGES,
    max_chars: int = MAX_ATTACHMENT_TEXT_CHARS,
) -> str:
    """Extract bounded text from a PDF; malformed documents raise a validation error."""
    text, _truncated = _extract_pdf_text(data, max_pages=max_pages, max_chars=max_chars)
    return text


def _validate_image(data: bytes) -> None:
    if not data:
        raise AttachmentValidationError("Invalid image file")
    try:
        from PIL import Image, UnidentifiedImageError
    except ImportError as exc:  # pragma: no cover - Pillow is a backend dependency
        raise AttachmentStorageError("Image support is unavailable") from exc
    try:
        with Image.open(io.BytesIO(data)) as image:
            image.verify()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise AttachmentValidationError("Invalid image file") from exc


def _extract_text_details(kind: str, data: bytes) -> tuple[str | None, bool]:
    if kind == "text":
        decoded = data.decode("utf-8", errors="replace")
        return decoded[:MAX_ATTACHMENT_TEXT_CHARS], len(decoded) > MAX_ATTACHMENT_TEXT_CHARS
    if kind == "pdf":
        if not data.startswith(b"%PDF-"):
            raise AttachmentValidationError("Invalid PDF file")
        return _extract_pdf_text(data)
    return None, False


def _attachment_dir(username: str, attachment_id: str) -> str:
    return get_user_app_path(username, f"chat_attachments/{attachment_id}")


def _validate_attachment_id(attachment_id: str) -> bool:
    return bool(_ATTACHMENT_ID_PATTERN.fullmatch(attachment_id or ""))


def _meta_path(username: str, attachment_id: str) -> str:
    return os.path.join(_attachment_dir(username, attachment_id), "meta.json")


def _content_path(username: str, attachment_id: str, extension: str) -> str:
    return os.path.join(_attachment_dir(username, attachment_id), f"content{extension}")


def validate_attachment_totals(attachments: Sequence[LoadedAttachment]) -> None:
    """Enforce one turn's aggregate image bytes and extracted-text bounds."""
    image_bytes = sum(loaded.size for loaded in attachments if loaded.kind == "image")
    if image_bytes > MAX_TOTAL_IMAGE_BYTES:
        raise AttachmentTooLargeError("Total image attachment size is too large")
    text_chars = sum(len(loaded.text or "") for loaded in attachments if loaded.kind in {"text", "pdf"})
    if text_chars > MAX_TOTAL_ATTACHMENT_TEXT_CHARS:
        raise AttachmentValidationError("Total attachment text is too large", status_code=422)


def save_attachment(username: str, filename: str, data: bytes) -> ChatAttachment:
    """Validate, extract text and store an uploaded attachment in the caller's namespace."""
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise AttachmentTooLargeError()
    name = sanitize_attachment_name(filename)
    extension, mime_type, kind = _extension_spec(name)
    if kind == "image":
        _validate_image(data)
    elif kind == "pdf" and not data:
        raise AttachmentValidationError("Invalid PDF file")

    text, text_truncated = _extract_text_details(kind, data)
    attachment_id = uuid4().hex
    attachment = ChatAttachment(
        id=attachment_id,
        name=name,
        mime_type=mime_type,
        kind=kind,
        size=len(data),
    )
    os.makedirs(_attachment_dir(username, attachment_id), exist_ok=True)
    content_path = _content_path(username, attachment_id, extension)
    meta_path = _meta_path(username, attachment_id)
    if not UniversalFileHandler.write_bytes(
        content_path,
        data,
        content_type=mime_type,
        require_s3_sync=True,
    ):
        raise AttachmentStorageError("Failed to store attachment")
    sidecar = {
        "id": attachment.id,
        "name": attachment.name,
        "mime_type": attachment.mime_type,
        "kind": attachment.kind,
        "size": attachment.size,
        "text": text[:MAX_ATTACHMENT_TEXT_CHARS] if text is not None else None,
        "text_truncated": text_truncated,
    }
    if not UniversalFileHandler.write_file(
        meta_path,
        json.dumps(sidecar, ensure_ascii=False, separators=(",", ":")),
        require_s3_sync=True,
    ):
        raise AttachmentStorageError("Failed to store attachment metadata")
    return attachment


def _read_sidecar(username: str, attachment_id: str) -> dict[str, Any]:
    raw = UniversalFileHandler.read_current_file(_meta_path(username, attachment_id))
    if not raw:
        raise AttachmentNotFoundError()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        raise AttachmentNotFoundError() from None
    if not isinstance(payload, dict) or payload.get("id") != attachment_id:
        raise AttachmentNotFoundError()
    return payload


def _attachment_from_meta(attachment_id: str, meta: dict[str, Any]) -> ChatAttachment:
    try:
        return ChatAttachment(
            id=attachment_id,
            name=str(meta["name"]),
            mime_type=str(meta["mime_type"]),
            kind=meta["kind"],
            size=int(meta["size"]),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise AttachmentNotFoundError() from exc


def load_attachment(
    username: str, attachment_id: str, *, include_data: bool = False
) -> LoadedAttachment:
    """Load attachment metadata and verify its bytes by size, optionally reading the bytes once."""
    if not _validate_attachment_id(attachment_id):
        raise AttachmentNotFoundError()
    meta = _read_sidecar(username, attachment_id)
    attachment = _attachment_from_meta(attachment_id, meta)
    extension = os.path.splitext(attachment.name)[1].lower()
    path = _content_path(username, attachment_id, extension)
    if UniversalFileHandler.get_file_info(path, strict=True) is None:
        raise AttachmentNotFoundError()
    data: bytes | None = None
    if include_data:
        data = UniversalFileHandler.read_bytes(path, strict=True)
        if data is None:
            raise AttachmentNotFoundError()
    text = meta.get("text")
    if attachment.kind not in {"text", "pdf"}:
        extracted: str | None = None
    elif isinstance(text, str):
        extracted = text[:MAX_ATTACHMENT_TEXT_CHARS]
    else:
        extracted = ""
    return LoadedAttachment(
        attachment=attachment,
        text=extracted,
        path=path,
        data=data,
        text_truncated=bool(meta.get("text_truncated", False)),
    )


def read_attachment_with_bytes(username: str, attachment_id: str) -> tuple[ChatAttachment, bytes]:
    """Load an attachment and its bytes in one content read, raising `AttachmentNotFoundError` when missing."""
    loaded = load_attachment(username, attachment_id, include_data=True)
    if loaded.data is None:
        raise AttachmentNotFoundError()
    return loaded.attachment, loaded.data


def image_data_url_from_bytes(mime_type: str, data: bytes) -> str:
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime_type};base64,{encoded}"


def read_attachment_context(username: str, attachment_id: str) -> LoadedAttachment:
    """Load one owned attachment with its extracted text or a single-read image data URL."""
    loaded = load_attachment(username, attachment_id)
    if loaded.kind != "image":
        return loaded
    return load_attachment(username, attachment_id, include_data=True)


def delete_attachment(username: str, attachment_id: str) -> bool:
    """Delete every stored file of one owned attachment through `UniversalFileHandler`."""
    if not _validate_attachment_id(attachment_id):
        raise AttachmentNotFoundError()
    directory = _attachment_dir(username, attachment_id)
    try:
        files = UniversalFileHandler.list_tree(directory)
    except Exception as exc:
        raise AttachmentStorageError("Failed to list attachment files") from exc
    if not files:
        raise AttachmentNotFoundError()
    for relative in files:
        if not UniversalFileHandler.remove(os.path.join(directory, relative), strict=True):
            raise AttachmentStorageError("Failed to delete attachment")
    try:
        os.rmdir(directory)
    except OSError:
        pass
    return True


def delete_attachment_ids(username: str, attachment_ids: Sequence[str]) -> int:
    """Delete the listed owned attachments, skipping ids that are absent or invalid."""
    deleted = 0
    for attachment_id in dict.fromkeys(attachment_ids):
        try:
            if delete_attachment(username, attachment_id):
                deleted += 1
        except AttachmentNotFoundError:
            continue
    return deleted


def delete_unreferenced_attachments(
    username: str,
    clerk_user_id: str,
    attachment_ids: Sequence[str],
) -> int:
    """Delete the listed attachments that no remaining message of the owner references."""
    candidates = list(dict.fromkeys(attachment_ids))
    if not candidates:
        return 0
    from app.chat.service import conversation_service

    referenced = conversation_service.referenced_attachment_ids(clerk_user_id, candidates)
    return delete_attachment_ids(username, [item for item in candidates if item not in referenced])


def _listed_attachment_entries(listing: Any) -> list[dict[str, Any]]:
    """Per-file listing metadata when available, otherwise paths with unknown times."""
    entries = getattr(listing, "entries", None)
    if isinstance(entries, list):
        return entries
    if isinstance(listing, list) and listing and isinstance(listing[0], dict):
        return listing
    return [{"path": str(item), "modified_at": None} for item in listing]


def reclaim_orphan_attachments(
    referenced_ids: set[str] | set[tuple[str, str]] | None = None,
    *,
    now: float | None = None,
    max_age_seconds: int = ORPHAN_ATTACHMENT_AGE_SECONDS,
) -> int:
    """Delete attachments older than `max_age_seconds` that no chat message of their owner references.

    Listing metadata supplies modification times without HEAD calls; only unreferenced
    attachments with unknown times are confirmed through `get_file_info`. Reference
    lookups run per owner in batches of `ORPHAN_REFERENCE_BATCH_SIZE`.
    """
    from app.chat.service import conversation_service

    try:
        owners = conversation_service.list_storage_owners()
    except Exception:
        logger.error(
            "Could not load chat attachment owners for orphan cleanup",
            exc_info=True,
            extra={
                "event_domain": "chat",
                "event_action": "attachment_cleanup",
                "event_outcome": "failure",
            },
        )
        return 0
    current_time = time.time() if now is None else now
    candidates_by_owner: dict[tuple[str, str], list[_OrphanCandidate]] = {}
    for clerk_user_id, username in owners:
        if not clerk_user_id or not username:
            continue
        try:
            directory = get_user_app_path(username, "chat_attachments")
            listing = UniversalFileHandler.list_tree(directory)
        except Exception:
            logger.error(
                "Could not list chat attachments for orphan cleanup",
                exc_info=True,
                extra={
                    "event_domain": "chat",
                    "event_action": "attachment_cleanup",
                    "event_outcome": "failure",
                    "fields": {"clerk_user_id": clerk_user_id},
                },
            )
            continue
        files_by_attachment: dict[str, list[tuple[str, float | None]]] = {}
        for entry in _listed_attachment_entries(listing):
            relative = str(entry.get("path") or "")
            parts = relative.split("/")
            if len(parts) != 2:
                continue
            attachment_id = parts[0]
            if not _validate_attachment_id(attachment_id):
                continue
            modified_at = entry.get("modified_at")
            value = float(modified_at) if modified_at is not None else None
            files_by_attachment.setdefault(attachment_id, []).append(
                (os.path.join(directory, relative), value)
            )
        owner_candidates: list[_OrphanCandidate] = []
        for attachment_id, files in files_by_attachment.items():
            known_times = [value for _path, value in files if value is not None]
            latest_known = max(known_times) if known_times else None
            needs_confirmation = any(value is None for _path, value in files)
            if latest_known is not None and current_time - latest_known <= max_age_seconds:
                continue
            owner_candidates.append(
                _OrphanCandidate(
                    clerk_user_id=clerk_user_id,
                    username=username,
                    attachment_id=attachment_id,
                    files=files,
                    latest_known=latest_known,
                    needs_confirmation=needs_confirmation,
                )
            )
        if owner_candidates:
            candidates_by_owner[(clerk_user_id, username)] = owner_candidates
    if not candidates_by_owner:
        return 0

    referenced_pairs: set[tuple[str, str]] = set()
    referenced_ids_set: set[str] = set()
    if referenced_ids is None:
        for (clerk_user_id, _username), owner_candidates in candidates_by_owner.items():
            for start in range(0, len(owner_candidates), ORPHAN_REFERENCE_BATCH_SIZE):
                batch = owner_candidates[start : start + ORPHAN_REFERENCE_BATCH_SIZE]
                try:
                    referenced = conversation_service.referenced_attachment_ids(
                        [(clerk_user_id, candidate.attachment_id) for candidate in batch]
                    )
                except Exception:
                    logger.error(
                        "Could not resolve chat attachment references for orphan cleanup",
                        exc_info=True,
                        extra={
                            "event_domain": "chat",
                            "event_action": "attachment_cleanup",
                            "event_outcome": "failure",
                        },
                    )
                    return 0
                pairs_attr = getattr(referenced, "pairs", None)
                if pairs_attr is not None:
                    referenced_pairs.update(
                        (str(owner), str(attachment_id)) for owner, attachment_id in pairs_attr
                    )
                else:
                    for referenced_item in referenced:
                        if isinstance(referenced_item, tuple) and len(referenced_item) == 2:
                            referenced_pairs.add((str(referenced_item[0]), str(referenced_item[1])))
                        else:
                            referenced_pairs.add((clerk_user_id, str(referenced_item)))
    else:
        pairs_from_args: set[tuple[str, str]] = set()
        ids_from_args: set[str] = set()
        for injected_item in referenced_ids:
            if isinstance(injected_item, tuple):
                pairs_from_args.add(injected_item)
            else:
                ids_from_args.add(injected_item)
        if pairs_from_args:
            referenced_pairs = pairs_from_args
        else:
            referenced_ids_set = ids_from_args

    reclaimed = 0
    for (clerk_user_id, username), owner_candidates in candidates_by_owner.items():
        for candidate in owner_candidates:
            if (clerk_user_id, candidate.attachment_id) in referenced_pairs:
                continue
            if candidate.attachment_id in referenced_ids_set:
                continue
            latest = candidate.latest_known
            if candidate.needs_confirmation:
                for file_path, known_time in candidate.files:
                    if known_time is not None:
                        continue
                    info = UniversalFileHandler.get_file_info(file_path)
                    modified_at = info.get("modified_at") if info else None
                    if modified_at is not None:
                        value = float(modified_at)
                        latest = value if latest is None else max(latest, value)
            if latest is None or current_time - latest <= max_age_seconds:
                continue
            try:
                if delete_attachment(username, candidate.attachment_id):
                    reclaimed += 1
            except AttachmentNotFoundError:
                continue
            except Exception:
                logger.warning(
                    "Orphan chat attachment cleanup failed",
                    exc_info=True,
                    extra={
                        "event_domain": "chat",
                        "event_action": "attachment_cleanup",
                        "event_outcome": "failure",
                        "fields": {
                            "clerk_user_id": clerk_user_id,
                            "attachment_id": candidate.attachment_id,
                        },
                    },
                )
    return reclaimed


def is_image_rejection_error(message: str) -> bool:
    """Whether an upstream provider error says the selected model cannot accept image content."""
    text = (message or "").lower()
    if not any(term in text for term in ("image", "vision", "multimodal", "multi-modal", "multi_modal")):
        return False
    return any(
        marker in text
        for marker in (
            "not support",
            "unsupported",
            "not accept",
            "invalid",
            "cannot",
            "can't",
            "text-only",
            "only supports text",
        )
    )


def is_image_rejection_failure(error: BaseException | str) -> bool:
    """Recognize image rejection from internal upstream detail while responses stay generic."""
    if isinstance(error, str):
        return is_image_rejection_error(error)
    current: BaseException | None = error
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if getattr(current, "upstream_error_kind", None) == "image_not_supported":
            return True
        if is_image_rejection_error(str(current)):
            return True
        current = current.__cause__ or current.__context__
    return False


def _model_marker_matches(normalized: str, marker: str) -> bool:
    search_from = 0
    while True:
        index = normalized.find(marker, search_from)
        if index == -1:
            return False
        if index == 0 or normalized[index - 1] in _MODEL_ID_DELIMITERS:
            return True
        search_from = index + 1


def model_accepts_images(model_id: str) -> bool:
    """Whether the model id is expected to accept image content parts; unknown models default to yes."""
    normalized = (model_id or "").strip().lower()
    return not any(_model_marker_matches(normalized, marker) for marker in _TEXT_ONLY_MODEL_MARKERS)


def text_attachments(attachments: Sequence[LoadedAttachment]) -> list[LoadedAttachment]:
    """Attachments whose extracted text belongs in the selected-source context."""
    return [loaded for loaded in attachments if loaded.text is not None]
