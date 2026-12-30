"""On-demand cropping of MinerU figure regions from a stored PaperReader PDF.

PaperReader stores only the original PDF and MinerU JSON. Reading views crop
figures lazily in the browser with PDF.js; HTML/PDF exports use this module to
open the stored PDF once and crop every referenced figure bbox at 200 dpi.
"""

import io
from collections.abc import Iterable
from contextlib import closing

from app.notes.export_routes import _valid_bbox
from app.shared.pdf import PdfDocument, PdfError, open_pdf

FIGURE_DPI = 200
FIGURE_JPEG_QUALITY = 90

FigureCropKey = tuple[int, tuple[float, float, float, float], tuple[float, float] | None]


class FigurePdfError(ValueError):
    """Raised when the PDF needed for figure cropping cannot be opened or rendered."""


def _render_figure(doc: PdfDocument, key: FigureCropKey) -> bytes | None:
    page_index, bbox_values, layout_size = key
    bbox = _valid_bbox(list(bbox_values))
    if bbox is None or not 0 <= page_index < doc.page_count:
        return None
    x0, y0, x1, y1 = bbox
    clip = doc.page_clip(page_index, (x0, y0, x1, y1), layout_size)
    if clip is None:
        return None
    buffer = io.BytesIO()
    with closing(doc.render(page_index, scale=FIGURE_DPI / 72, clip=clip)) as image:
        image.save(buffer, format="JPEG", quality=FIGURE_JPEG_QUALITY, dpi=(FIGURE_DPI, FIGURE_DPI))
    return buffer.getvalue()


def crop_pdf_figures(pdf_data: bytes, requests: Iterable[FigureCropKey]) -> dict[FigureCropKey, bytes]:
    """Open ``pdf_data`` once and crop every distinct ``(page_index, bbox, layout_size)``.

    Requests whose page or bbox cannot be located in the PDF are omitted from
    the returned mapping.
    """
    unique_requests = list(dict.fromkeys(requests))
    if not unique_requests:
        return {}

    cropped: dict[FigureCropKey, bytes] = {}
    try:
        doc = open_pdf(pdf_data)
    except PdfError as exc:
        raise FigurePdfError("PDF file could not be opened for figure extraction") from exc
    with doc:
        try:
            for key in unique_requests:
                image = _render_figure(doc, key)
                if image is not None:
                    cropped[key] = image
        except (PdfError, OSError) as exc:
            raise FigurePdfError("PDF pages could not be rendered for figure extraction") from exc
    return cropped
