from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from threading import Barrier

import pikepdf
import pytest

from app.shared.pdf import PdfError, PdfPasswordError, blank_pdf, open_pdf
from tests.pdf_factory import Page, make_pdf

_PASSWORD_PDF = Path(__file__).parents[1] / "fixtures/pdf/password.pdf"
_RED = (255, 0, 0)
_WHITE = (255, 255, 255)


@pytest.mark.parametrize("data", [b"", b"just text", b"%PDF-1.7\n1 0 obj\n<<", make_pdf(0)])
def test_invalid_pdf(data):
    with pytest.raises(PdfError, match="Data format error") as exc:
        open_pdf(data)
    assert type(exc.value) is PdfError


def test_password_required():
    for source in (_PASSWORD_PDF, _PASSWORD_PDF.read_bytes()):
        with pytest.raises(PdfPasswordError, match="PDF requires a password"):
            open_pdf(source)


@pytest.mark.parametrize("cut", ["trailer", "endstream", "midstream"])
def test_truncated_pdf_recovers_annotated_pages(cut):
    output = BytesIO()
    with pikepdf.open(BytesIO(make_pdf(["First", "Second"]))) as pdf:
        # An annotation makes text extraction reopen a copy of the document.
        annotation = pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Text, Rect=[10, 10, 30, 30])
        pdf.pages[0].Annots = [pdf.make_indirect(annotation)]
        mode = pikepdf.ObjectStreamMode.disable if cut == "trailer" else pikepdf.ObjectStreamMode.generate
        pdf.save(output, object_stream_mode=mode)

    data = output.getvalue()
    if cut == "trailer":
        truncated = data.rpartition(b"trailer")[0]
    elif cut == "endstream":
        truncated = data.rpartition(b"endstream")[0] + b"ends"
    else:
        start = data.index(b"stream\n", data.rindex(b"/XRef")) + len(b"stream\n")
        truncated = data[: (start + data.rindex(b"endstream")) // 2]
    with open_pdf(data) as original, open_pdf(truncated) as recovered:
        assert recovered.page_count == original.page_count == 2
        for index, text in enumerate(["First", "Second"]):
            assert recovered.text(index) == original.text(index) == text
            assert recovered.render(index, scale=1) == original.render(index, scale=1)


def test_repair_propagates_cancellation(monkeypatch):
    def cancel(*args, **kwargs):
        raise RuntimeError("cancelled")

    monkeypatch.setattr(pikepdf, "open", cancel)
    with pytest.raises(RuntimeError, match="cancelled"):
        open_pdf(b"damaged")


def test_path_input(tmp_path):
    path = tmp_path / "notes.pdf"
    with pytest.raises(FileNotFoundError):
        open_pdf(path)
    path.write_bytes(make_pdf(["Café (x)\\y", "next"]))
    for source in (path, str(path)):
        with open_pdf(source) as doc:
            assert doc.page_count == 2
            assert doc.text(0) == "Café (x)\\y"
            assert doc.text(1) == "next"


def test_page_unavailable():
    with open_pdf(make_pdf()) as doc:
        with pytest.raises(PdfError):
            doc.text(-1)
        with pytest.raises(PdfError):
            doc.render(1, scale=1)
    doc.close()
    with pytest.raises(PdfError):
        doc.page_size(0)


@pytest.mark.parametrize(
    ("rotation", "size", "center"),
    [
        (0, (200, 120), (20, 30)),
        (90, (120, 200), (90, 20)),
        (180, (200, 120), (180, 90)),
        (270, (120, 200), (30, 180)),
    ],
)
def test_rotation_and_reading_order(rotation, size, center):
    page = Page("First\nSecond", [((10, 20, 30, 40), (1, 0, 0))], size=(200, 120), rotate=rotation)
    with open_pdf(make_pdf([page])) as doc:
        assert doc.page_size(0) == size
        before = doc.render(0, scale=1)
        assert doc.text(0) == "First\nSecond"
        after = doc.render(0, scale=1)
    assert after.mode == "RGB"
    assert after.size == size
    assert after.getpixel(center) == _RED
    assert after.getpixel((5, 5)) == _WHITE
    assert before.tobytes() == after.tobytes()


def test_crop_box_limits_visible_content():
    page = Page(
        text=[(40, 30, "Above"), (40, 110, "Inside"), (230, 130, "Right"), (40, 200, "Below")],
        rects=[((80, 120, 100, 140), (1, 0, 0))],
        size=(320, 240),
        crop_box=(30, 65, 220, 145),
    )
    with open_pdf(make_pdf([page])) as doc:
        assert doc.page_size(0) == (190, 80)
        assert doc.text(0).strip() == "Inside"
        image = doc.render(0, scale=1)
        clip = doc.render(0, scale=2, clip=(40, 20, 60, 40))
    assert image.size == (190, 80)
    assert image.getpixel((55, 30)) == _RED
    assert clip.size == (40, 40)
    assert clip.getpixel((10, 20)) == _WHITE
    assert clip.getpixel((30, 20)) == _RED


def test_page_clip_matches_rounded_crop_size_and_preserves_scaled_visible_layouts():
    page = Page(size=(200, 120), crop_box=(-40, 0, 240.25, 150.25), user_unit=2)
    with open_pdf(make_pdf([page])) as doc:
        assert doc.page_clip(0, (210, 130, 250, 150), (560, 300)) == pytest.approx((65, 35, 85, 45), abs=0.2)
        assert doc.page_clip(0, (130, 70, 170, 90), (400, 240)) == (65, 35, 85, 45)
        assert doc.page_clip(0, (10, 10, 40, 30), (560, 300)) is None


@pytest.mark.parametrize("source", ["page", "parent", "grandparent", "override"])
def test_page_clip_uses_effective_page_boxes(source):
    output = BytesIO()
    with pikepdf.open(BytesIO(make_pdf())) as pdf:
        root = pdf.Root.Pages
        page = pdf.pages[0].obj
        parent = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Pages, Parent=root, Kids=[page], Count=1))
        root.Kids = [parent]
        page.Parent = parent
        del page.MediaBox
        del page.Rotate
        parent.UserUnit = 2
        if source == "override":
            parent.MediaBox = [0, 0, 600, 300]
            parent.CropBox = [0, 0, 600, 300]
            parent.Rotate = 180
        target = {"page": page, "parent": parent, "grandparent": root, "override": page}[source]
        target.MediaBox = pdf.make_indirect(pikepdf.Array([200, 120, 0, 0]))
        target.CropBox = pdf.make_indirect(pikepdf.Array([240, 150, -40, -20]))
        target.Rotate = 90
        pdf.save(output)

    with open_pdf(output.getvalue()) as doc:
        assert doc.page_size(0) == (120, 200)
        assert doc.page_clip(0, (95, 105, 105, 125), (170, 280)) == (75, 65, 85, 85)


def test_disjoint_crop_uses_inherited_media_box():
    output = BytesIO()
    with pikepdf.open(BytesIO(make_pdf())) as pdf:
        pdf.Root.Pages.MediaBox = [700, 100, 900, 220]
        del pdf.pages[0].obj["/MediaBox"]
        pdf.pages[0].CropBox = [0, 0, 400, 120]
        pdf.save(output)
    with open_pdf(output.getvalue()) as doc:
        assert doc.page_size(0) == (200, 120)
        assert doc.page_clip(0, (20, 20, 40, 40), (400, 120)) == (10, 20, 20, 40)


@pytest.mark.parametrize("inherited_crop", [False, True])
def test_annotated_page_text_uses_visible_box_after_disjoint_crop(inherited_crop):
    page = Page(
        size=(400, 200),
        text=[(50, 50, "Visible"), (250, 50, "Outside")],
        rects=[((65, 65, 85, 75), (1, 0, 0))],
        rotate=90,
    )
    output = BytesIO()
    with pikepdf.open(BytesIO(make_pdf([page]))) as pdf:
        parent = pdf.Root.Pages
        source = pdf.pages[0].obj
        parent.MediaBox = [20, 60, 220, 180]
        del source.MediaBox
        target = parent if inherited_crop else source
        target.CropBox = [300, 0, 700, 120]
        annotation = pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Text, Rect=[30, 80, 50, 100])
        source.Annots = [pdf.make_indirect(annotation)]
        pdf.save(output)

    with open_pdf(output.getvalue()) as doc:
        before = doc.render(0, scale=1)
        assert before.getpixel((70, 55)) == _RED
        for _ in range(2):
            assert doc.text(0).strip() == "Visible"
            assert doc.page_size(0) == (120, 200)
            assert doc.render(0, scale=1) == before


def test_page_clip_reads_metadata_once_only_for_mismatched_layouts(monkeypatch, caplog):
    calls = 0

    def fail(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise pikepdf.PdfError("unreadable")

    monkeypatch.setattr(pikepdf, "open", fail)
    page = Page(size=(200, 120), crop_box=(0, 0, 400, 120))
    with open_pdf(make_pdf([page, Page(size=(200, 120))])) as doc:
        box = (20, 20, 40, 40)
        assert doc.page_clip(0, box, (200, 120)) == box
        assert calls == 0
        assert doc.page_clip(0, box, (400, 120)) == box
        assert doc.page_clip(1, box, (400, 120)) == (10, 20, 20, 40)
        assert calls == 1
        assert "Could not read PDF page" in caplog.text


@pytest.mark.parametrize("crop", [None, (20, 10, 20, 110)])
def test_invalid_crop_uses_visible_size(crop):
    with open_pdf(make_pdf([Page(size=(200, 120), crop_box=crop)])) as doc:
        assert doc.page_clip(0, (140, 85, 280, 170), (280, 170)) == pytest.approx((100, 60, 200, 120))


def test_clip_intersection_and_rounding():
    page = Page(size=(100.0001, 70.2), rects=[((40, 20, 60, 40), (1, 0, 0))])
    with open_pdf(make_pdf([page])) as doc:
        image = doc.render(0, scale=1.5)
        assert image.size == (150, 106)
        clipped = doc.render(0, scale=1.5, clip=(30.1, 19.9999, 120, 45.2))
        assert clipped.size == (105, 38)
        assert clipped.tobytes() == image.crop((45, 30, 150, 68)).tobytes()
        assert clipped.getpixel((30, 15)) == _RED
        assert doc.render(0, scale=1, clip=(-2, -1, 0.0001, 0.0001)).size == (1, 1)
        with pytest.raises(PdfError):
            doc.render(0, scale=1, clip=(101, 0, 110, 10))


def test_oversized_images_use_a_lower_scale(monkeypatch):
    monkeypatch.setattr("app.shared.pdf._MAX_PIXELS", 10_000)
    with open_pdf(make_pdf([Page(size=(400, 100))])) as doc:
        assert doc.render(0, scale=0.5).size == (200, 50)
        assert doc.render(0, scale=3).size == (200, 50)
        crop = doc.render(0, scale=3, clip=(350, 0, 450, 25))
        assert 9500 <= crop.width * crop.height <= 10_000
        assert doc.render(0, scale=3, clip=(10, 10, 20, 20)).size == (30, 30)
    with open_pdf(make_pdf([Page(size=(1, 5000))])) as doc:
        image = doc.render(0, scale=3)
        assert image.width * image.height <= 10_000


def test_close_table_rows():
    # PDFium inserts spaces between these cells even across the row boundary.
    rows = [(72, 72, "aaa"), (144, 72, "---"), (200, 79, "XXX"), (272, 79, "ddd")]
    with open_pdf(make_pdf([Page(rows)])) as doc:
        assert doc.text(0) == "aaa ---\nXXX ddd"


def test_concurrent_documents():
    sources = [make_pdf([Page(f"Doc {i}\nLine", size=(150, 100), rotate=i % 4 * 90)]) for i in range(8)]
    start = Barrier(8)

    def read(source):
        with open_pdf(source) as doc:
            return doc.text(0), doc.render(0, scale=1.5).tobytes()

    def worker(source):
        start.wait(timeout=10)
        return read(source)

    expected = list(map(read, sources))
    with ThreadPoolExecutor(max_workers=8) as pool:
        assert list(pool.map(worker, sources * 3)) == expected * 3


def test_blank_pdf():
    with open_pdf(blank_pdf(2)) as doc:
        assert doc.page_count == 2
        for i in range(2):
            assert doc.text(i) == ""
            assert doc.render(i, scale=1).getextrema() == ((255, 255),) * 3
    with pytest.raises(PdfError):
        blank_pdf(0)
