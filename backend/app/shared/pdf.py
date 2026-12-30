"""PDF reading and rendering with serialized access to PDFium."""

import io
import logging
import math
import os
import threading
from collections import Counter
from collections.abc import Iterator
from contextlib import closing, contextmanager
from decimal import Decimal
from functools import cached_property
from pathlib import Path

import PIL
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from PIL import Image

RENDERER = f"pdfium-{pdfium.PDFIUM_INFO.build}+pillow-{PIL.__version__}"
_LOCK = threading.RLock()
_INT_MAX = 2**31 - 1
# An A0 page at 300 dpi fits; larger images would take gigabytes of memory.
_MAX_PIXELS = 150_000_000
_Box = tuple[float, float, float, float]

# The standard PDFium build still renders regular widgets in XFA documents.
logging.getLogger(pdfium.PdfDocument.__module__).addFilter(
    lambda record: not record.getMessage().startswith("init_forms() called on XFA pdf")
)


class PdfError(ValueError):
    """The PDF or requested page could not be read."""


class PdfPasswordError(PdfError):
    """Opening the document requires a password."""


@contextmanager
def _operation() -> Iterator[None]:
    # PDFium shares process state across documents and releases the GIL.
    with _LOCK:
        try:
            yield
        except pdfium.PdfiumError as exc:
            if exc.err_code == raw.FPDF_ERR_PASSWORD:
                raise PdfPasswordError("PDF requires a password") from exc
            raise PdfError(str(exc)) from exc


def _load(data: bytes) -> pdfium.PdfDocument:
    doc = pdfium.PdfDocument(data)
    try:
        doc.init_forms()
        return doc
    except BaseException:
        doc.close()
        raise


def _open(data: bytes) -> tuple[pdfium.PdfDocument, bytes]:
    try:
        return _load(data), data
    except pdfium.PdfiumError as exc:
        if exc.err_code != raw.FPDF_ERR_FORMAT:
            raise

        # The page objects can be intact even when the final cross-reference stream is incomplete.
        if data.rfind(b"/XRef") > data.rfind(b"endobj"):
            data += b"\nendstream\nendobj\n%%EOF\n"
            try:
                return _load(data), data
            except pdfium.PdfiumError as retry_error:
                if retry_error.err_code != raw.FPDF_ERR_FORMAT:
                    raise

        import pikepdf

        try:
            output = io.BytesIO()
            with pikepdf.open(io.BytesIO(data), suppress_warnings=True) as pdf:
                if not pdf.pages:
                    raise exc
                pdf.save(output, fix_metadata_version=False)
        except pikepdf.PikepdfError as repair_error:
            raise exc from repair_error
        repaired = output.getvalue()
        return _load(repaired), repaired


def _page_box(value: object) -> _Box | None:
    import pikepdf

    if not isinstance(value, (pikepdf.Array, tuple)) or len(value) != 4:
        return None
    if not all(type(v) in (int, float, Decimal) and math.isfinite(v) for v in value):
        return None
    x0, y0, x1, y1 = map(float, value)
    if x0 == x1 or y0 == y1:
        return None
    return min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)


def _read_layout_crops(data: bytes) -> dict[int, tuple[_Box, float]] | None:
    import pikepdf

    crops: dict[int, tuple[_Box, float]] = {}
    try:
        # PDFium renders inherited boxes but its CropBox getter reads only the page dictionary.
        with pikepdf.open(io.BytesIO(data), inherit_page_attributes=True) as pdf:
            for i, page in enumerate(pdf.pages):
                crop = _page_box(page.get("/CropBox"))
                if crop is None:
                    continue
                unit = page.get("/UserUnit")
                crops[i] = crop, float(unit) if isinstance(unit, (int, Decimal)) and unit > 0 else 1.0
    except (pikepdf.PikepdfError, OSError):
        logging.getLogger(__name__).warning("Could not read PDF page boxes and units", exc_info=True)
        return None
    return crops


class PdfDocument:
    def __init__(self, data: bytes):
        with _operation():
            self._doc: pdfium.PdfDocument | None
            self._doc, self._data = _open(data)
            self.page_count = len(self._doc)

    def __enter__(self) -> "PdfDocument":
        return self

    def __exit__(self, *args) -> None:
        self.close()

    def close(self) -> None:
        with _operation():
            if self._doc is not None:
                self._doc.close()
                self._doc = None
            self._data = b""

    @contextmanager
    def _page(self, index: int) -> Iterator[pdfium.PdfPage]:
        with _operation():
            if self._doc is None or not 0 <= index < self.page_count:
                raise PdfError("Page unavailable")
            with closing(self._doc.get_page(index)) as page:
                # An empty CropBox makes PDFium use the effective MediaBox even when inherited.
                if min(page.get_size()) <= 0:
                    page.set_cropbox(0, 0, 0, 0)
                yield page

    def page_size(self, index: int) -> tuple[float, float]:
        with self._page(index) as page:
            return page.get_size()

    @cached_property
    def _layout_crops(self) -> dict[int, tuple[_Box, float]] | None:
        return _read_layout_crops(self._data)

    def _layout_frame(
        self, page: pdfium.PdfPage, index: int, layout_size: tuple[float, float]
    ) -> tuple[float, float, float, float]:
        width, height = page.get_size()
        visible = (width, height, 0.0, 0.0)
        if self._layout_crops is None:
            # A broken page tree can still leave PDFium with a usable page dictionary.
            crop, unit = _page_box(page.get_cropbox(fallback_ok=False)), 1.0
        else:
            crop, unit = self._layout_crops.get(index, (None, 1.0))
        if crop is None:
            return visible
        # PDFium's bounds stay usable when the MediaBox is invalid.
        left, bottom, right, top = crop
        vl, vb, vr, vt = page.get_bbox()
        if left >= vr or bottom >= vt or right <= vl or top <= vb:
            return visible
        if max(vl - left, vb - bottom, right - vr, top - vt) < 0.01:
            return visible

        rotation = page.get_rotation()
        width, height = right - left, top - bottom
        if rotation in (90, 270):
            width, height = height, width
        # Layout producers can round the physical page dimensions to whole points.
        if abs(layout_size[0] - width * unit) >= 1 or abs(layout_size[1] - height * unit) >= 1:
            return visible

        # Rotation selects which two margins precede the visible top-left corner.
        dx, dy = {
            0: (vl - left, top - vt),
            90: (vb - bottom, vl - left),
            180: (right - vr, vb - bottom),
            270: (top - vt, right - vr),
        }[rotation]
        return width, height, dx, dy

    def page_clip(self, index: int, box: _Box, layout_size: tuple[float, float] | None) -> _Box | None:
        """Map a top-left layout box to the visible, rotated page."""
        with self._page(index) as page:
            width, height = page.get_size()
            x0, y0, x1, y1 = box
            if layout_size is not None and layout_size != (width, height):
                frame_w, frame_h, dx, dy = self._layout_frame(page, index, layout_size)
                sx, sy = frame_w / layout_size[0], frame_h / layout_size[1]
                x0, x1 = x0 * sx - dx, x1 * sx - dx
                y0, y1 = y0 * sy - dy, y1 * sy - dy
            if not all(map(math.isfinite, (x0, y0, x1, y1))) or x0 >= width or y0 >= height or x1 <= 0 or y1 <= 0:
                return None
            return x0, y0, x1, y1

    def text(self, index: int) -> str:
        with self._page(index) as page:
            if not page.formenv and raw.FPDFPage_GetAnnotCount(page) == 0:
                return _text(page)
            # Flattening can change pixels on subsequent renders, even after reloading the page.
            with closing(_load(self._data)) as copy:
                with closing(copy.get_page(index)) as original:
                    # Flattening reads boxes from the page dictionary and can lose the inherited viewport.
                    original.set_cropbox(*page.get_bbox())
                    if raw.FPDFPage_Flatten(original, raw.FLAT_NORMALDISPLAY) == raw.FLATTEN_FAIL:
                        raise PdfError("Could not flatten PDF annotations")
                with closing(copy.get_page(index)) as flattened:
                    return _text(flattened)

    def render(self, index: int, *, scale: float, clip: _Box | None = None) -> Image.Image:
        """Draw a page, at a lower scale when the image would exceed ``_MAX_PIXELS``."""
        with self._page(index) as page:
            width, height = page.get_size()
            if not math.isfinite(scale) or scale <= 0:
                raise PdfError("Invalid render scale")
            x0, y0, x1, y1 = clip or (0, 0, width, height)
            x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, width), min(y1, height)
            if not (x0 < x1 and y0 < y1):
                raise PdfError("Empty PDF clip")
            w_pt, h_pt = x1 - x0, y1 - y0
            scale = min(scale, math.sqrt(_MAX_PIXELS / w_pt / h_pt), _MAX_PIXELS / max(w_pt, h_pt))
            while True:
                full_w, full_h = _pixels(width, scale), _pixels(height, scale)
                left, top = math.floor(x0 * scale + 0.001), math.floor(y0 * scale + 0.001)
                w, h = max(1, _pixels(x1, scale) - left), max(1, _pixels(y1, scale) - top)
                if w * h <= _MAX_PIXELS:
                    break
                # Rounding outwards can add a substantial fraction of a narrow bitmap.
                scale *= math.sqrt(_MAX_PIXELS / (w * h))

            with closing(pdfium.PdfBitmap.new_native(w, h, raw.FPDFBitmap_BGR)) as bitmap:
                bitmap.fill_rect((255, 255, 255, 255), 0, 0, w, h)
                args = (bitmap, page, -left, -top, full_w, full_h, 0, raw.FPDF_ANNOT)
                raw.FPDF_RenderPageBitmap(*args)
                if page.formenv:
                    raw.FPDF_FFLDraw(page.formenv, *args)
                # Pillow decodes BGR into its own RGB buffer.
                return bitmap.to_pil()


def _pixels(points: float, scale: float) -> int:
    extent = points * scale
    if not 0 < extent <= _INT_MAX:
        raise PdfError("Invalid PDF render dimensions")
    return max(1, math.ceil(extent - 0.001))


def _text(page: pdfium.PdfPage) -> str:
    rotation = raw.FPDFPage_GetRotation(page)
    with closing(page.get_textpage()) as text:
        directions = Counter(
            round(math.degrees(raw.FPDFText_GetCharAngle(text, i)) / 90) % 4
            for i in range(text.count_chars())
            if not raw.FPDFText_IsGenerated(text, i) and raw.FPDFText_GetUnicode(text, i) > 32
        )
        direction = directions.most_common(1)[0][0] if directions else rotation
        if direction == rotation:
            return _lines(text, page.get_bbox(), direction)
    # PDFium determines reading order when the text page is loaded.
    raw.FPDFPage_SetRotation(page, direction)
    try:
        with closing(page.get_textpage()) as text:
            return _lines(text, page.get_bbox(), direction)
    finally:
        raw.FPDFPage_SetRotation(page, rotation)


def _lines(text: pdfium.PdfTextPage, bounds: _Box, direction: int) -> str:
    x0, y0, x1, y1 = bounds
    result: list[str] = []
    previous = gap = None
    for i in range(text.count_chars()):
        code = raw.FPDFText_GetUnicode(text, i)
        if raw.FPDFText_IsGenerated(text, i) and code in (10, 13, 32):
            if code != 13:
                gap = len(result) if code == 32 else None
                result.append(chr(code))
            continue
        left, bottom, right, top = text.get_charbox(i)
        x, y = (left + right) / 2, (bottom + top) / 2
        if not (x0 <= x <= x1 and y0 <= y <= y1):
            continue

        # Generated spaces can bridge table rows. Compare extents perpendicular to the baseline.
        span = (left, right) if direction % 2 else (bottom, top)
        if span[1] > span[0]:
            if gap is not None and previous and min(span[1], previous[1]) <= max(span[0], previous[0]):
                result[gap] = "\n"
            previous = span
        gap = None
        if code in (0xFFFE, 2):
            result.append("-\n")
        elif code == 13:
            continue
        elif (code < 32 and code not in (9, 10)) or 0x7F <= code < 0xA0 or code == 0xFFFF:
            result.append("\ufffd")
        else:
            result.append(chr(code))
    # Some fonts expose supplementary characters as two UTF-16 code units.
    return "".join(result).encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def open_pdf(source: bytes | str | os.PathLike[str]) -> PdfDocument:
    return PdfDocument(source if isinstance(source, bytes) else Path(source).read_bytes())


def blank_pdf(pages: int) -> bytes:
    if pages < 1:
        raise PdfError("A PDF needs at least one page")
    output = io.BytesIO()
    with _operation(), closing(pdfium.PdfDocument.new()) as doc:
        for _ in range(pages):
            doc.new_page(595, 842).close()
        doc.save(output)
    return output.getvalue()
