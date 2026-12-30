"""Small deterministic PDFs for tests. Coordinates use the unrotated page."""

from collections.abc import Sequence
from dataclasses import dataclass

Box = tuple[float, float, float, float]


@dataclass(frozen=True)
class Page:
    text: str | Sequence[tuple[float, float, str]] = ""
    rects: Sequence[tuple[Box, tuple[float, float, float]]] = ()
    size: tuple[float, float] = (595, 842)
    rotate: int = 0
    crop_box: Box | None = None  # PDF coordinates, measured from the bottom left.
    user_unit: float = 1


def _content(page: Page) -> bytes:
    height = page.size[1]
    commands = []
    for (x0, y0, x1, y1), (r, g, b) in page.rects:
        commands.append(f"{r} {g} {b} rg {x0} {height - y1} {x1 - x0} {y1 - y0} re f")
    lines = page.text
    if isinstance(lines, str):
        lines = [(72, 72 + i * 16, line) for i, line in enumerate(lines.splitlines())]
    for x, y, text in lines:
        data = text.encode("latin-1").hex()
        commands.append(f"0 g BT /F1 12 Tf {x} {height - y} Td <{data}> Tj ET")
    return "\n".join(commands).encode("ascii")


def make_pdf(pages: int | Sequence[Page | str] = 1) -> bytes:
    if isinstance(pages, int):
        pages = [Page()] * pages
    kids = " ".join(f"{4 + i * 2} 0 R" for i in range(len(pages)))
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ]
    for item in pages:
        page = Page(text=item) if isinstance(item, str) else item
        width, height = page.size
        crop = f"/CropBox [{' '.join(map(str, page.crop_box))}]" if page.crop_box else ""
        unit = f"/UserUnit {page.user_unit} " if page.user_unit != 1 else ""
        objects.append(
            (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] {crop} /Rotate {page.rotate} "
                f"{unit}/Resources << /Font << /F1 3 0 R >> >> /Contents {len(objects) + 2} 0 R >>"
            ).encode()
        )
        stream = _content(page)
        objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")

    pdf = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    size = len(objects) + 1
    xref = [f"xref\n0 {size}\n0000000000 65535 f \n"]
    for number, obj in enumerate(objects, 1):
        xref.append(f"{len(pdf):010} 00000 n \n")
        pdf.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref.append(f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{len(pdf)}\n%%EOF\n")
    pdf.extend("".join(xref).encode())
    return bytes(pdf)
