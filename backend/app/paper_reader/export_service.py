import base64
import math
import mimetypes
import re
from urllib.parse import unquote, urlparse

import httpx

from .figure_service import FigureCropKey, FigurePdfError, crop_pdf_figures
from .pdf_render import render_paper_reader_pdf
from .storage_service import PaperReaderStorageError, read_document_file_bytes, read_document_pdf_bytes

IMG_TAG_PATTERN = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
ATTR_SRC_PATTERN = re.compile(r'(\bsrc=)(["\'])(?P<value>[^"\']*)\2', re.IGNORECASE)
ATTR_PDF_PATTERN = re.compile(r'\sdata-pdf-(page|bbox|page-size)=(["\'])([^"\']*)\2', re.IGNORECASE)
PAPER_READER_FILE_PREFIX = "/api/paper_reader/task/"
TRUSTED_REMOTE_IMAGE_HOSTS = {"cdn-mineru.openxlab.org.cn"}
MAX_REMOTE_IMAGE_BYTES = 15 * 1024 * 1024


class PaperReaderImageEmbeddingError(RuntimeError):
    """Raised when a paper-owned image cannot be made self-contained."""


def _paper_reader_file_path_from_src(src: str, task_id: str) -> str | None:
    parsed = urlparse(src)
    path = unquote(parsed.path or src)
    prefix = f"{PAPER_READER_FILE_PREFIX}{task_id}/file/"
    if not path.startswith(prefix):
        return None
    file_path = path[len(prefix) :]
    return file_path or None


def _parse_layout_size(value: str | None) -> tuple[float, float] | None:
    if not value:
        return None
    try:
        width, height = map(float, value.split(","))
    except ValueError:
        return None
    if not all(math.isfinite(side) and side > 0 for side in (width, height)):
        return None
    return width, height


def _parse_pdf_crop_key(tag: str) -> FigureCropKey | None:
    attrs = {name.lower(): value for name, _, value in ATTR_PDF_PATTERN.findall(tag)}
    if "page" not in attrs or "bbox" not in attrs:
        return None
    try:
        page_index = int(attrs["page"])
        coords = [float(part) for part in attrs["bbox"].split(",")]
    except ValueError:
        return None
    if page_index < 0 or len(coords) != 4 or not all(math.isfinite(value) for value in coords):
        return None
    x1, y1, x2, y2 = coords
    if x2 <= x1 or y2 <= y1:
        return None
    return (page_index, (x1, y1, x2, y2), _parse_layout_size(attrs.get("page-size")))


def _replace_img_src(tag: str, new_src: str) -> str:
    return ATTR_SRC_PATTERN.sub(lambda m: f'{m.group(1)}"{new_src}"', tag, count=1)


def read_trusted_remote_image(src: str) -> tuple[bytes, str]:
    """Download one allow-listed MinerU image for a self-contained export."""
    parsed = urlparse(src)
    if parsed.scheme != "https" or parsed.hostname not in TRUSTED_REMOTE_IMAGE_HOSTS:
        raise ValueError("Untrusted remote image URL")
    response = httpx.get(src, follow_redirects=False, timeout=15.0)
    response.raise_for_status()
    content_type = response.headers.get("content-type", "").split(";", 1)[0].lower()
    if not content_type.startswith("image/"):
        raise ValueError("Remote URL did not return an image")
    if len(response.content) > MAX_REMOTE_IMAGE_BYTES:
        raise ValueError("Remote image exceeds export size limit")
    return response.content, content_type


def _crop_requested_figures(html: str, *, username: str, task_id: str) -> dict[FigureCropKey, bytes]:
    crop_keys: list[FigureCropKey] = []
    for match in IMG_TAG_PATTERN.finditer(html):
        key = _parse_pdf_crop_key(match.group(0))
        if key is not None:
            crop_keys.append(key)
    if not crop_keys:
        return {}
    try:
        pdf_bytes = read_document_pdf_bytes(username, task_id)
    except (FileNotFoundError, PaperReaderStorageError):
        return {}
    try:
        return crop_pdf_figures(pdf_bytes, crop_keys)
    except FigurePdfError:
        return {}


def embed_paper_reader_images(html: str, *, username: str, task_id: str) -> str:
    """Replace PaperReader figure/image references with data URIs so exports are self-contained."""
    cropped_figures = _crop_requested_figures(html, username=username, task_id=task_id)

    def replace(match: re.Match[str]) -> str:
        crop_key = _parse_pdf_crop_key(match.group(0))
        tag = ATTR_PDF_PATTERN.sub("", match.group(0))
        src_match = ATTR_SRC_PATTERN.search(tag)
        if not src_match:
            return tag
        src = src_match.group("value")

        if crop_key is not None and crop_key in cropped_figures:
            data_uri = f"data:image/jpeg;base64,{base64.b64encode(cropped_figures[crop_key]).decode('ascii')}"
            return _replace_img_src(tag, data_uri)

        file_path = _paper_reader_file_path_from_src(src, task_id)
        if file_path:
            try:
                data = read_document_file_bytes(username, task_id, file_path)
            except (FileNotFoundError, ValueError, PaperReaderStorageError) as exc:
                raise PaperReaderImageEmbeddingError(src) from exc
            mime_type = mimetypes.guess_type(file_path)[0] or "application/octet-stream"
            data_uri = f"data:{mime_type};base64,{base64.b64encode(data).decode('ascii')}"
            return _replace_img_src(tag, data_uri)

        parsed = urlparse(src)
        if parsed.scheme == "https" and parsed.hostname in TRUSTED_REMOTE_IMAGE_HOSTS:
            try:
                data, mime_type = read_trusted_remote_image(src)
            except (httpx.HTTPError, ValueError) as exc:
                raise PaperReaderImageEmbeddingError(src) from exc
            data_uri = f"data:{mime_type};base64,{base64.b64encode(data).decode('ascii')}"
            return _replace_img_src(tag, data_uri)

        if crop_key is not None:
            raise PaperReaderImageEmbeddingError(src or "#pdf-figure")

        return tag

    return IMG_TAG_PATTERN.sub(replace, html)


def build_paper_reader_pdf_export(*, html: str, username: str, task_id: str) -> bytes:
    embedded_html = embed_paper_reader_images(html, username=username, task_id=task_id)
    return render_paper_reader_pdf(embedded_html)
