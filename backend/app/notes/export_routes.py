"""
Note rendering and export endpoints.

Handles serving static files from task directories (images, JSON data)
with path traversal protection and S3/local storage abstraction.
"""

import json
import mimetypes
import re
from pathlib import Path
from typing import Any

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from app.auth.dependencies import get_current_username
from app.notes import trash
from app.notes.note_helpers import (
    _get_s3_key_for_task_file,
    _use_object_storage,
)
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.pdf_manifest import read_pdf_manifest
from app.shared.s3_service import S3Service
from app.shared.user_paths import _is_within_dir, resolve_user_task_folder

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)
# Read-only task assets resolve only under the notes task directory; uploaded papers
# live under PaperReader/<id>, so serving a task file cannot expose a paper and
# skips the ownership scan.
static_router = APIRouter(route_class=trash.LiveNoteRoute)


def _is_all_pages_json_request(file_path: str) -> bool:
    """Check if the request is for an all_pages.json file in slides_img or frames directory."""
    parts = Path(file_path).parts
    return len(parts) == 2 and parts[0] in ("slides_img", "frames") and parts[1] == "all_pages.json"


def _escape_markdown_dollars(content: str) -> str:
    escaped: list[str] = []
    backslashes = 0
    for character in content:
        if character == "\\":
            backslashes += 1
            escaped.append(character)
        elif character == "$":
            escaped.append("$" if backslashes % 2 else "\\$")
            backslashes = 0
        else:
            backslashes = 0
            escaped.append(character)
    return "".join(escaped)


def _mineru_markdown_content(span_type: Any, content: str) -> str:
    if span_type in {"inline_equation", "interline_equation"}:
        stripped = content.strip()
        if stripped:
            delimiter = "$" if span_type == "inline_equation" else "$$"
            return f"{delimiter}{stripped}{delimiter}"
    return _escape_markdown_dollars(content)


def _collect_mineru_text_and_markdown(value: Any) -> tuple[str, str]:
    if isinstance(value, dict):
        text_parts: list[str] = []
        markdown_parts: list[str] = []
        content = value.get("content")
        if isinstance(content, str) and value.get("type") != "image":
            text_parts.append(content)
            markdown_parts.append(_mineru_markdown_content(value.get("type"), content))
        for child in value.values():
            if child is content:
                continue
            child_text, child_markdown = _collect_mineru_text_and_markdown(child)
            if child_text:
                text_parts.append(child_text)
                markdown_parts.append(child_markdown)
        return " ".join(text_parts), " ".join(markdown_parts)
    if isinstance(value, list):
        text_parts = []
        markdown_parts = []
        for item in value:
            item_text, item_markdown = _collect_mineru_text_and_markdown(item)
            if item_text:
                text_parts.append(item_text)
                markdown_parts.append(item_markdown)
        return " ".join(text_parts), " ".join(markdown_parts)
    return "", ""


def _collect_mineru_text(value: Any) -> str:
    return _collect_mineru_text_and_markdown(value)[0]


def _first_mineru_string(value: Any, key: str) -> str | None:
    if isinstance(value, dict):
        item = value.get(key)
        if isinstance(item, str) and item.strip():
            return item.strip()
        for child in value.values():
            found = _first_mineru_string(child, key)
            if found:
                return found
    if isinstance(value, list):
        for child in value:
            found = _first_mineru_string(child, key)
            if found:
                return found
    return None


def _collect_mineru_math_spans(value: Any) -> list[dict[str, str]]:
    spans: list[dict[str, str]] = []
    if isinstance(value, dict):
        span_type = value.get("type")
        content = value.get("content")
        if span_type in {"inline_equation", "interline_equation"} and isinstance(content, str) and content.strip():
            spans.append({"type": str(span_type), "text": content.strip()})
        for child in value.values():
            if child is content:
                continue
            spans.extend(_collect_mineru_math_spans(child))
    elif isinstance(value, list):
        for child in value:
            spans.extend(_collect_mineru_math_spans(child))
    return spans


def _valid_bbox(value: Any) -> list[float] | None:
    if not isinstance(value, list) or len(value) != 4:
        return None
    try:
        x1, y1, x2, y2 = [float(item) for item in value]
    except (TypeError, ValueError):
        return None
    if x2 <= x1 or y2 <= y1:
        return None
    return [x1, y1, x2, y2]


def _looks_like_reference_list(text: str) -> bool:
    if len(text) < 1000:
        return False
    sample = text[:5000]
    return len(re.findall(r"(?:^|\s)\[\d+\]", sample)) >= 5


_HARD_SKIP_BLOCK_TYPES = {
    "aside_text": "layout_text",
    "chart": "image_block",
    "fig": "image_block",
    "figure": "image_block",
    "footer": "footer_block",
    "header": "header_block",
    "image": "image_block",
    "page_footnote": "footnote_block",
    "page_number": "page_number",
    "ref_text": "reference_block",
    "table": "table_block",
}
_SOFT_FORMULA_BLOCK_TYPES = {"equation", "inline_equation", "interline_equation"}
_REFERENCE_HEADING_RE = re.compile(
    r"^(?:references|references and notes|references cited|bibliography|acknowledg(?:e)?ments?|致谢|参考文献)$",
    re.IGNORECASE,
)
_APPENDIX_HEADING_RE = re.compile(r"^(?:[A-Za-z]\.?\s+)?(?:appendix|appendices)\b|^附录", re.IGNORECASE)
_NUMBERED_HEADING_RE = re.compile(r"^\s*(\d+(?:\.\d+)*)\.?\s+\S")
_HEADING_NUMBER_PREFIX_RE = re.compile(r"^\s*(?:\d+(?:\.\d+)*\.\s*|\d+(?:\.\d+)*\s+|[IVXLCDM]+\.\s*|[A-Za-z]\.\s+)")
_REFERENCE_OR_CONTACT_TOKEN_RE = re.compile(
    r"""(?ix)
    (?:url\s*:?\s*)?(?:https?://|ftp://|www\.)[^\s<>"']+
    |(?:doi\s*:?\s*)?10\.\d{4,9}/[^\s<>"']+
    |(?:e-?mail\s*:?\s*|mailto:)?[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}
    """
)
_PURE_NUMBER_RE = re.compile(r"^(?:\d+(?:[.\-–]\d+)*|[ivxlcdm]+|[a-z])(?:[.)、:：])?$", re.IGNORECASE)
_LATEX_WORD_COMMAND_RE = re.compile(
    r"\\(?:text|textrm|textit|textbf|mathrm|mathbf|mathit|mathcal|mathbb|operatorname|boldsymbol)\s*\{[^{}]*\}",
    re.IGNORECASE,
)
_MATH_SYMBOLS = set("=+-−–×÷*/^_<>≠≈≤≥∑∏∫√∞∂∇±∈∉⊂⊆∪∩→←⇒⇔|")


def _is_heading_block_type(block_type: str) -> bool:
    normalized = block_type.lower()
    return any(token in normalized for token in ("title", "heading", "section_header"))


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        parsed = int(value.strip())
        return parsed if parsed > 0 else None
    return None


def _explicit_heading_level(raw_block: dict[str, Any]) -> int | None:
    for key in ("text_level", "level", "heading_level"):
        explicit = _positive_int(raw_block.get(key))
        if explicit is not None:
            return explicit
    return None


def _normalize_heading_name(text: str) -> str:
    normalized = " ".join(text.split())
    normalized = _HEADING_NUMBER_PREFIX_RE.sub("", normalized, count=1)
    return normalized.strip().strip(":：").strip().casefold()


def _is_reference_heading(name: str) -> bool:
    return bool(_REFERENCE_HEADING_RE.fullmatch(name))


def _is_appendix_heading(name: str) -> bool:
    return bool(_APPENDIX_HEADING_RE.match(name))


def _heading_level_from_type(block_type: str, text: str) -> int:
    numbered = _NUMBERED_HEADING_RE.match(text)
    if numbered:
        return numbered.group(1).count(".") + 1
    if "sub" in block_type.lower():
        return 2
    return 1


def _mineru_heading_level(raw_block: dict[str, Any], block_type: str, text: str) -> int | None:
    explicit = _explicit_heading_level(raw_block)
    if explicit is not None:
        return explicit
    if _is_heading_block_type(block_type):
        return _heading_level_from_type(block_type, text)
    normalized = " ".join(text.split())
    if len(normalized) > 120 or normalized.endswith((".", "。", ";", "；", ":", "：")):
        return None
    name = _normalize_heading_name(text)
    if _is_reference_heading(name) or _is_appendix_heading(name):
        return _heading_level_from_type(block_type, text)
    numbered = _NUMBERED_HEADING_RE.match(normalized)
    if not numbered or not re.search(r"[A-Z\u4e00-\u9fff]", normalized[len(numbered.group(0)) :]):
        return None
    return numbered.group(1).count(".") + 1


def _trusted_heading_level(raw_block: dict[str, Any], block_type: str, text: str) -> int | None:
    explicit = _explicit_heading_level(raw_block)
    if explicit is not None:
        return explicit
    if not _is_heading_block_type(block_type):
        return None
    return _heading_level_from_type(block_type, text)


def _only_reference_or_contact_tokens(text: str) -> bool:
    residual, replacements = _REFERENCE_OR_CONTACT_TOKEN_RE.subn(" ", text)
    if replacements == 0:
        return False
    residual = re.sub(r"[\s,;:()\[\]{}<>\"'，。；：、（）【】《》|/\\-]+", "", residual)
    return not residual


def _looks_like_pure_formula(text: str) -> bool:
    stripped = text.strip()
    for open_token, close_token in (("$$", "$$"), ("$", "$"), ("\\(", "\\)"), ("\\[", "\\]")):
        if (
            stripped.startswith(open_token)
            and stripped.endswith(close_token)
            and len(stripped) > len(open_token) + len(close_token)
        ):
            inner = stripped[len(open_token) : len(stripped) - len(close_token)]
            if open_token == "$" and "$" in inner:
                continue
            if open_token == "$$" and "$$" in inner:
                continue
            return True
    begin_end = re.match(r"^\\begin\{([A-Za-z*]+)\}.*\\end\{\1\}$", stripped, re.DOTALL)
    if begin_end:
        return True
    if not any(character in _MATH_SYMBOLS for character in stripped):
        return False
    cleaned = _LATEX_WORD_COMMAND_RE.sub(" ", stripped)
    cleaned = re.sub(r"\\[A-Za-z]+\*?", " ", cleaned)
    cleaned = re.sub(r"\d+(?:\.\d+)?", " ", cleaned)
    if re.search(r"[\u4e00-\u9fff]", cleaned):
        return False
    return not re.search(r"[A-Za-z]{4,}", cleaned)


def _looks_like_pure_number(text: str) -> bool:
    stripped = text.strip().strip("()[]{}（）【】").strip()
    return bool(stripped) and bool(_PURE_NUMBER_RE.fullmatch(stripped))


class _MineruTranslationClassifier:
    """Marks translatable blocks and classifies skipped sections or content."""

    def __init__(self) -> None:
        self._skip_section_level: int | None = None

    def classify(
        self, block_type: str, text: str, raw_block: dict[str, Any]
    ) -> tuple[str | None, str | None]:
        stripped = text.strip()
        if not stripped:
            return ("empty_text", "hard")
        block_type_key = block_type.lower()
        hard_reason = _HARD_SKIP_BLOCK_TYPES.get(block_type_key)
        if hard_reason is not None:
            return (hard_reason, "hard")
        heading_level = _mineru_heading_level(raw_block, block_type, stripped)
        heading_name = _normalize_heading_name(stripped) if heading_level is not None else None
        if heading_level is not None and _is_reference_heading(heading_name or ""):
            if self._skip_section_level is None or heading_level <= self._skip_section_level:
                self._skip_section_level = heading_level
            return ("reference_section", "soft")
        if self._skip_section_level is not None:
            trusted_level = _trusted_heading_level(raw_block, block_type, stripped)
            if trusted_level is not None:
                trusted_name = _normalize_heading_name(stripped)
                if _is_appendix_heading(trusted_name) or trusted_level <= self._skip_section_level:
                    self._skip_section_level = None
        if self._skip_section_level is not None:
            return ("reference_section", "soft")
        if block_type_key in _SOFT_FORMULA_BLOCK_TYPES:
            return ("formula", "soft")
        if _looks_like_reference_list(stripped):
            return ("reference_list", "soft")
        if _only_reference_or_contact_tokens(stripped):
            return ("link_or_contact", "soft")
        if _looks_like_pure_formula(stripped):
            return ("formula", "soft")
        if _looks_like_pure_number(stripped):
            return ("numbering", "soft")
        return (None, None)

    def is_translatable(self, block_type: str, text: str, raw_block: dict[str, Any]) -> bool:
        return self.classify(block_type, text, raw_block)[0] is None


def _is_translatable_mineru_text(
    block_type: str,
    text: str,
    raw_block: dict[str, Any] | None = None,
    classifier: _MineruTranslationClassifier | None = None,
) -> bool:
    active_classifier = classifier or _MineruTranslationClassifier()
    return active_classifier.is_translatable(block_type, text, raw_block or {})


def _extract_mineru_layout(payload: dict[str, Any], source_file: str | None = None) -> dict[str, Any]:
    pdf_info = payload.get("pdf_info")
    if not isinstance(pdf_info, list):
        return {"pages": [], "source_file": source_file}

    pages: list[dict[str, Any]] = []
    classifier = _MineruTranslationClassifier()
    for fallback_page_index, raw_page in enumerate(pdf_info):
        if not isinstance(raw_page, dict):
            continue
        page_size = raw_page.get("page_size")
        if not isinstance(page_size, list) or len(page_size) != 2:
            continue
        try:
            page_width = float(page_size[0])
            page_height = float(page_size[1])
        except (TypeError, ValueError):
            continue
        if page_width <= 0 or page_height <= 0:
            continue

        page_index = raw_page.get("page_idx", fallback_page_index)
        try:
            page_index = int(page_index)
        except (TypeError, ValueError):
            page_index = fallback_page_index

        raw_blocks = raw_page.get("para_blocks") or raw_page.get("preproc_blocks") or []
        if not isinstance(raw_blocks, list):
            raw_blocks = []

        blocks: list[dict[str, Any]] = []
        for fallback_block_index, raw_block in enumerate(raw_blocks):
            if not isinstance(raw_block, dict):
                continue
            bbox = _valid_bbox(raw_block.get("bbox"))
            if bbox is None:
                continue
            block_index = raw_block.get("index", fallback_block_index)
            block_id = f"p{page_index}-b{block_index}"
            raw_text, raw_markdown = _collect_mineru_text_and_markdown(raw_block)
            text = " ".join(raw_text.split())
            markdown = " ".join(raw_markdown.split())
            block_type = str(raw_block.get("type") or "unknown")
            skip_reason, skip_kind = classifier.classify(block_type, text, raw_block)
            block: dict[str, Any] = {
                "id": block_id,
                "pageIndex": page_index,
                "type": block_type,
                "bbox": bbox,
                "text": text,
                "isTranslatableText": skip_reason is None,
            }
            if markdown != text:
                block["markdown"] = markdown
            if skip_reason is not None:
                block["translationSkipReason"] = skip_reason
                block["translationSkipKind"] = skip_kind
            image_path = _first_mineru_string(raw_block, "image_path")
            if image_path:
                block["imagePath"] = image_path
            html = _first_mineru_string(raw_block, "html")
            if html:
                block["html"] = html
            math_spans = _collect_mineru_math_spans(raw_block)
            if math_spans:
                block["mathSpans"] = math_spans
            blocks.append(block)

        pages.append(
            {
                "pageIndex": page_index,
                "width": page_width,
                "height": page_height,
                "blocks": blocks,
            }
        )

    return {"pages": pages, "source_file": source_file}


def _find_mineru_layout(task_dir: str) -> dict[str, Any]:
    if _use_object_storage():
        json_paths = sorted(UniversalFileHandler.list_files(task_dir, "*.json"))
    else:
        local_task_dir = Path(task_dir)
        json_paths = sorted(str(path) for path in local_task_dir.glob("*.json") if path.is_file())

    for json_path in json_paths:
        file_name = Path(json_path).name
        if file_name == "pdf_manifest.json":
            continue
        if _use_object_storage():
            content = UniversalFileHandler.read_file(json_path)
        else:
            content = Path(json_path).read_text(encoding="utf-8")
        if not content:
            continue
        try:
            payload = json.loads(content)
        except json.JSONDecodeError:
            continue
        layout = _extract_mineru_layout(payload, file_name)
        if layout["pages"]:
            return layout
    return {"pages": [], "source_file": None}


@static_router.get("/task/{task_id}/file/{file_path:path}")
def get_static_file(
    task_id: str,
    file_path: str,
    username: str = Depends(get_current_username),
):
    """Serve task files, returning an empty object for missing page analysis."""
    if ".." in Path(file_path).parts:
        raise HTTPException(status_code=403, detail="Access denied: Path traversal detected")

    is_all_pages_request = _is_all_pages_json_request(file_path)

    if _use_object_storage():
        key = _get_s3_key_for_task_file(username, task_id, Path(file_path).as_posix())
        logger.debug(
            "Static file requested from object storage",
            extra={
                "event_domain": "storage",
                "event_action": "static_file_read",
                "event_outcome": "unknown",
                "fields": {"username": username, "file_path": file_path, "s3_key": key},
            },
        )
        if not key:
            logger.error(
                "Static file storage key resolution failed",
                extra={
                    "event_domain": "storage",
                    "event_action": "static_file_key_resolve",
                    "event_outcome": "failure",
                    "fields": {"username": username, "file_path": file_path},
                },
            )
            raise HTTPException(status_code=500, detail="Could not resolve file path")
        try:
            s3 = S3Service()
            obj = s3.s3_client.get_object(Bucket=s3.bucket_name, Key=key)
        except Exception as exc:
            if isinstance(exc, ClientError) and exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey"):
                if is_all_pages_request:
                    return JSONResponse(content={})
                raise HTTPException(status_code=404, detail="File not found") from exc
            logger.warning("Static file object storage read failed for %s", key, exc_info=True)
            raise StorageReadError(f"Could not read {Path(file_path).name}; try again later") from exc

        media_type = obj.get("ContentType") or mimetypes.guess_type(file_path)[0] or "application/octet-stream"
        return StreamingResponse(obj["Body"].iter_chunks(), media_type=media_type)

    task_dir = resolve_user_task_folder(username, task_id)
    # Files are directly in the task directory
    full_path = Path(task_dir, file_path).resolve()

    if not _is_within_dir(str(full_path), task_dir):
        raise HTTPException(status_code=403, detail="Access denied: Path traversal detected")

    if not full_path.exists() or not full_path.is_file():
        # For all_pages.json, return empty object instead of 404
        # This handles cases where no images were processed for the note
        if is_all_pages_request:
            return JSONResponse(content={}, media_type="application/json")
        raise HTTPException(status_code=404, detail="File not found")

    media_type = mimetypes.guess_type(str(full_path))[0] or "application/octet-stream"
    return FileResponse(str(full_path), media_type=media_type)


@router.get("/task/{task_id}/pdf-manifest")
def get_pdf_manifest(
    task_id: str,
    username: str = Depends(get_current_username),
):
    """Return the PDF manifest for a task, mapping hash IDs to PDF metadata.

    Returns empty object {} if no manifest exists (task has no PDFs).
    """
    if ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=403, detail="Access denied: Path traversal detected")

    return read_pdf_manifest(resolve_user_task_folder(username, task_id))


@router.get("/task/{task_id}/mineru-layout")
def get_mineru_layout(
    task_id: str,
    username: str = Depends(get_current_username),
):
    """Return normalized MinerU PDF layout boxes for a task, if available."""
    if ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=403, detail="Access denied: Path traversal detected")

    task_dir = resolve_user_task_folder(username, task_id)
    layout = _find_mineru_layout(task_dir)
    return JSONResponse(content=layout, media_type="application/json")
