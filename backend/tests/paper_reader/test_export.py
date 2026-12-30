import asyncio
import base64
from io import BytesIO
from unittest.mock import patch
from urllib.parse import unquote

import pikepdf
import pytest
from PIL import Image, ImageChops

from app.shared.pdf import open_pdf
from tests.pdf_factory import Page, make_pdf


@pytest.fixture(autouse=True)
def _paper_owned(monkeypatch):
    monkeypatch.setattr(
        "app.paper_reader.document_routes.is_paper_reader_document",
        lambda *_args, **_kwargs: True,
    )


def test_export_paper_reader_pdf_returns_pdf(authenticated_client):
    response = authenticated_client.post(
        "/api/paper_reader/export/pdf",
        json={
            "title": "Exported Paper",
            "task_id": "task-paper",
            "html": "<!doctype html><html><body><h1>Exported Paper</h1><p>Hello PDF.</p></body></html>",
        },
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/pdf"
    assert response.content.startswith(b"%PDF")


@pytest.mark.parametrize(
    ("route", "extension"),
    [
        ("/api/paper_reader/export/html", ".html"),
        ("/api/paper_reader/export/pdf", ".pdf"),
    ],
)
def test_export_routes_encode_chinese_and_emoji_titles(authenticated_client, route, extension):
    response = authenticated_client.post(
        route,
        json={
            "title": '量子/"注意力" 🚀',
            "task_id": "task-paper",
            "html": "<!doctype html><html><body><p>标题</p></body></html>",
        },
    )

    assert response.status_code == 200, response.text
    header = response.headers["content-disposition"]
    header.encode("latin-1")
    assert header.startswith(f'attachment; filename="paper-reader-export{extension}"; ')
    assert unquote(header.split("filename*=UTF-8''", 1)[1]) == f"量子__注意力_ 🚀{extension}"


def _assert_red_figure(pdf_bytes: bytes):
    with open_pdf(pdf_bytes) as pdf:
        red, green, blue = pdf.render(0, scale=1).split()
    assert ImageChops.subtract(red, ImageChops.lighter(green, blue)).getextrema()[1] > 200


def test_export_paper_reader_pdf_embeds_paper_reader_file_images(authenticated_client):
    png = BytesIO()
    Image.new("RGBA", (24, 24), "red").save(png, format="PNG")

    with patch("app.paper_reader.export_service.read_document_file_bytes", return_value=png.getvalue()) as read_file:
        response = authenticated_client.post(
            "/api/paper_reader/export/pdf",
            json={
                "title": "Image Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body><p>Figure</p>"
                    '<img src="/api/paper_reader/task/task-paper/file/images/figure.png" alt="Figure">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 200
    assert response.content.startswith(b"%PDF")
    _assert_red_figure(response.content)
    read_file.assert_called_once()
    assert read_file.call_args.args[1:] == ("task-paper", "images/figure.png")


def test_export_paper_reader_pdf_renders_formula_svg_images(authenticated_client):
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20">'
        '<path d="M2 10h36" stroke="black"/><circle cx="20" cy="10" r="4" fill="black"/>'
        "</svg>"
    )
    svg_data_uri = f"data:image/svg+xml;base64,{base64.b64encode(svg.encode()).decode()}"

    response = authenticated_client.post(
        "/api/paper_reader/export/pdf",
        json={
            "title": "Formula Paper",
            "task_id": "task-paper",
            "html": f'<!doctype html><html><body><img src="{svg_data_uri}" alt="formula"></body></html>',
        },
    )

    assert response.status_code == 200
    with open_pdf(response.content) as pdf:
        assert pdf.page_count == 1
        page = pdf.render(0, scale=2)
    # At 144 dpi the 36 CSS px stroke and 8 CSS px circle span 54 by 12 pixels.
    bounds = ImageChops.invert(page.convert("L")).getbbox()
    assert bounds is not None
    assert page.crop(bounds).size == pytest.approx((54, 12), abs=1)


def test_export_paper_reader_html_embeds_images_and_keeps_rendered_katex(authenticated_client):
    png_bytes = b"\x89PNG\r\n\x1a\nself-contained-image"
    rendered_math = '<span class="katex"><math><mi>x</mi></math></span>'

    with patch("app.paper_reader.export_service.read_document_file_bytes", return_value=png_bytes):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Rendered Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body>"
                    f"{rendered_math}"
                    '<img src="/api/paper_reader/task/task-paper/file/images/figure.png" alt="Figure">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert rendered_math in response.text
    assert 'src="data:image/png;base64,' in response.text
    assert "/api/paper_reader/task/task-paper/file/images/figure.png" not in response.text


def test_export_paper_reader_html_reports_missing_paper_image(authenticated_client):
    with patch(
        "app.paper_reader.export_service.read_document_file_bytes",
        side_effect=FileNotFoundError("paper-image"),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Missing Image Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body>"
                    '<img src="/api/paper_reader/task/task-paper/file/images/missing.png" alt="Missing">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 502
    assert response.json()["detail"] == "Failed to embed one or more paper images"


def test_export_paper_reader_html_embeds_trusted_mineru_cdn_images(authenticated_client):
    jpeg_bytes = b"\xff\xd8\xfftrusted-mineru-image"
    image_url = "https://cdn-mineru.openxlab.org.cn/result/task/figure.jpg"

    with patch(
        "app.paper_reader.export_service.read_trusted_remote_image",
        return_value=(jpeg_bytes, "image/jpeg"),
    ) as read_remote_image:
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "MinerU Paper",
                "task_id": "mineru-paper",
                "html": f'<!doctype html><html><body><img src="{image_url}" alt="MinerU"></body></html>',
            },
        )

    assert response.status_code == 200
    assert 'src="data:image/jpeg;base64,' in response.text
    assert image_url not in response.text
    read_remote_image.assert_called_once_with(image_url)


def test_export_paper_reader_html_reports_trusted_image_embedding_failure(authenticated_client):
    image_url = "https://cdn-mineru.openxlab.org.cn/result/task/missing.jpg"

    with patch(
        "app.paper_reader.export_service.read_trusted_remote_image",
        side_effect=ValueError("download failed"),
    ):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Incomplete MinerU Paper",
                "task_id": "mineru-paper",
                "html": f'<!doctype html><html><body><img src="{image_url}" alt="MinerU"></body></html>',
            },
        )

    assert response.status_code == 502
    assert response.json()["detail"] == "Failed to embed one or more paper images"


def test_export_paper_reader_html_does_not_fetch_untrusted_remote_images(authenticated_client):
    image_url = "https://example.com/private-image.png"

    with patch("app.paper_reader.export_service.read_trusted_remote_image") as read_remote_image:
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "External Paper",
                "task_id": "external-paper",
                "html": f'<!doctype html><html><body><img src="{image_url}" alt="External"></body></html>',
            },
        )

    assert response.status_code == 200
    assert image_url in response.text
    read_remote_image.assert_not_called()


@pytest.mark.parametrize(
    ("route", "target"),
    [
        ("/api/paper_reader/export/pdf", "app.paper_reader.export_routes.build_paper_reader_pdf_export"),
        ("/api/paper_reader/export/html", "app.paper_reader.export_routes.embed_paper_reader_images"),
    ],
)
def test_export_routes_run_blocking_work_outside_the_event_loop(authenticated_client, route, target):
    seen = {}

    def fake_export(*_args, **_kwargs):
        try:
            asyncio.get_running_loop()
            seen["inside_event_loop"] = True
        except RuntimeError:
            seen["inside_event_loop"] = False
        return b"%PDF-fake" if route.endswith("pdf") else "<html></html>"

    with patch(target, side_effect=fake_export):
        response = authenticated_client.post(
            route,
            json={"title": "Loop", "task_id": "task-paper", "html": "<html><body>x</body></html>"},
        )

    assert response.status_code == 200
    assert seen == {"inside_event_loop": False}


def test_export_pdf_logs_render_failure_and_returns_500(authenticated_client):
    with (
        patch("app.paper_reader.export_service.render_paper_reader_pdf", side_effect=RuntimeError("boom")),
        patch("app.paper_reader.export_routes.logger") as logger,
    ):
        response = authenticated_client.post(
            "/api/paper_reader/export/pdf",
            json={"title": "Stuck", "task_id": "task-paper", "html": "<html><body>x</body></html>"},
        )

    assert response.status_code == 500
    assert response.json()["detail"] == "Failed to export paper PDF"
    logger.exception.assert_called_once()


FIGURE_PAGE = Page(
    size=(612, 792),
    rects=[((100, 100, 244, 172), (1, 0, 0)), ((100, 300, 244, 372), (0, 0, 1))],
)


def _extract_data_uris(html: str) -> list[bytes]:
    import re

    return [base64.b64decode(m) for m in re.findall(r'src="data:image/jpeg;base64,([^"]+)"', html)]


def test_export_paper_reader_html_crops_figures_from_stored_pdf_once(authenticated_client):
    pdf_bytes = make_pdf([FIGURE_PAGE])
    expired_cdn = "https://cdn-mineru.openxlab.org.cn/result/expired/fig.jpg"

    with (
        patch("app.paper_reader.export_service.read_document_pdf_bytes", return_value=pdf_bytes) as read_pdf,
        patch("app.paper_reader.figure_service.open_pdf", wraps=open_pdf) as open_document,
        patch("app.paper_reader.export_service.read_trusted_remote_image") as read_remote,
    ):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Dynamic Crop Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body>"
                    f'<img src="{expired_cdn}" data-pdf-page="0" data-pdf-bbox="100,100,244,172" alt="Red">'
                    '<img data-pdf-bbox="100,300,244,372" data-pdf-page="0" src="#pdf-figure" alt="Blue">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 200
    read_pdf.assert_called_once()
    open_document.assert_called_once_with(pdf_bytes)
    read_remote.assert_not_called()
    assert expired_cdn not in response.text
    assert "data-pdf-page" not in response.text
    assert "data-pdf-bbox" not in response.text
    images = _extract_data_uris(response.text)
    assert len(images) == 2
    for data, color in zip(images, [(255, 0, 0), (0, 0, 255)], strict=True):
        with Image.open(BytesIO(data)) as image:
            assert image.info["dpi"] == (200, 200)
            # Both 144 by 72 pt crops start between pixels, so each edge rounds outward.
            assert image.size == (401, 201)
            assert image.getpixel((200, 100)) == pytest.approx(color, abs=10)


def test_export_paper_reader_pdf_crops_figures_from_stored_pdf(authenticated_client):
    pdf_bytes = make_pdf([FIGURE_PAGE])

    with patch("app.paper_reader.export_service.read_document_pdf_bytes", return_value=pdf_bytes) as read_pdf:
        response = authenticated_client.post(
            "/api/paper_reader/export/pdf",
            json={
                "title": "Dynamic PDF Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body>"
                    '<figure><img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="100,100,244,172" alt="Red"></figure>'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 200
    assert response.content.startswith(b"%PDF")
    read_pdf.assert_called_once()
    _assert_red_figure(response.content)


def _export_figure(client, format, pdf_bytes, images, *, expected_size=None):
    with patch("app.paper_reader.export_service.read_document_pdf_bytes", return_value=pdf_bytes):
        response = client.post(
            f"/api/paper_reader/export/{format}",
            json={
                "title": "Layout coordinates",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><head><style>"
                    "img { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 72pt }"
                    f"</style></head><body>{images}</body></html>"
                ),
            },
        )
    assert response.status_code == 200
    if format == "pdf":
        if expected_size:
            with pikepdf.open(BytesIO(response.content)) as exported:
                (image,) = exported.pages[0].get_images().values()
                assert (image.Width, image.Height) == expected_size
        with open_pdf(response.content) as pdf:
            return pdf.render(0, scale=1)
    (jpeg,) = _extract_data_uris(response.text)
    result = Image.open(BytesIO(jpeg))
    if expected_size:
        assert result.size == expected_size
    return result


@pytest.mark.parametrize("format", ["html", "pdf"])
@pytest.mark.parametrize(
    ("crop", "rotation", "unit", "size", "bbox", "inherited"),
    [
        ((0, 0, 400, 120), 0, 1, "400,120", "65,35,85,45", False),
        ((-40, -20, 240, 150), 0, 1, "280,170", "105,65,125,75", False),
        ((-40, -20, 240, 150), 90, 1, "170,280", "95,105,105,125", False),
        ((-40, -20, 270, 150), 180, 1, "310,170", "185,95,205,105", False),
        ((-40, -20, 270, 150), 270, 1, "170,310", "65,185,75,205", False),
        ((-40, -20, 240, 150), 90, 2, "340,560", "190,210,210,250", False),
        ((-40, -20, 240, 150), 90, 1, "120,200", "75,65,85,85", False),
        ((210, 0, 410, 120), 0, 1, "200,120", "65,35,85,45", False),
        ((0, 0, 400, 120), 0, 1, "400,120", "65,35,85,45", True),
        ((0, 0, 400, 120), 0, 1, "200,120", "65,35,85,45", True),
        ((-40, -20, 240, 150), 90, 1, "170,280", "95,105,105,125", True),
    ],
)
def test_export_page_box_coordinates(authenticated_client, format, crop, rotation, unit, size, bbox, inherited):
    page = Page(size=(200, 120), crop_box=crop, rotate=rotation, user_unit=unit, rects=[((65, 35, 85, 45), (1, 0, 0))])
    data = make_pdf([page])
    if inherited:
        output = BytesIO()
        with pikepdf.open(BytesIO(data)) as pdf:
            for key in ("/CropBox", "/Rotate") if rotation else ("/CropBox",):
                pdf.Root.Pages[key] = pdf.pages[0][key]
                del pdf.pages[0].obj[key]
            pdf.save(output, deterministic_id=True)
        data = output.getvalue()
    tag = f'<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="{bbox}" data-pdf-page-size="{size}">'
    expected_size = {0: (57, 28), 90: (29, 57), 180: (56, 29), 270: (28, 56)}[rotation]
    with _export_figure(authenticated_client, format, data, tag, expected_size=expected_size) as image:
        assert image.getpixel((image.width // 2, image.height // 2)) == pytest.approx((255, 0, 0), abs=10)


@pytest.mark.parametrize("format", ["html", "pdf"])
def test_export_uses_page_crop_when_page_tree_contains_a_cycle(authenticated_client, format):
    page = Page(size=(200, 120), crop_box=(0, 0, 400, 120), rects=[((65, 35, 85, 45), (1, 0, 0))])
    # Point the last child back to the root while preserving the cross-reference offsets.
    data = make_pdf([page, page]).replace(b"/Kids [4 0 R 6 0 R]", b"/Kids [4 0 R 2 0 R]")
    tag = '<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="65,35,85,45" data-pdf-page-size="400,120">'
    with _export_figure(authenticated_client, format, data, tag, expected_size=(57, 28)) as image:
        assert image.getpixel((image.width // 2, image.height // 2)) == pytest.approx((255, 0, 0), abs=10)


@pytest.mark.parametrize("format", ["html", "pdf"])
def test_export_uses_crop_box_when_media_box_is_empty(authenticated_client, format):
    page = Page(crop_box=(0, 0, 595, 842), rects=[((165, 445, 185, 455), (1, 0, 0))])
    data = make_pdf([page]).replace(b"/MediaBox [0 0 595 842]", b"/MediaBox [0 0 595 000]")
    tag = '<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="165,445,185,455" data-pdf-page-size="595,842">'
    with _export_figure(authenticated_client, format, data, tag, expected_size=(56, 28)) as image:
        assert image.getpixel((image.width // 2, image.height // 2)) == pytest.approx((255, 0, 0), abs=10)


@pytest.mark.parametrize("format", ["html", "pdf"])
def test_export_scales_layout_bbox_for_user_unit(authenticated_client, format):
    page = Page(size=(200, 120), user_unit=2, rects=[((65, 35, 85, 45), (1, 0, 0))])
    pdf_bytes = make_pdf([page])
    tag = '<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="130,70,170,90" data-pdf-page-size="400,240">'
    with _export_figure(authenticated_client, format, pdf_bytes, tag) as image:
        assert image.getpixel((image.width // 2, image.height // 2)) == pytest.approx((255, 0, 0), abs=10)


@pytest.mark.parametrize("format", ["html", "pdf"])
def test_export_scales_layout_bbox_on_rotated_crop_box(authenticated_client, format):
    page = Page(
        size=(200, 120),
        crop_box=(20, 10, 180, 110),
        rotate=90,
        rects=[((60, 70, 80, 90), (1, 0, 0)), ((60, 50, 80, 70), (0, 0, 1))],
    )
    # The visible page is 100 x 160 after rotation. Layout scales x by 2 and y by 3.
    tag = '<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="40,120,120,180" data-pdf-page-size="200,480">'
    with _export_figure(authenticated_client, format, make_pdf([page]), tag) as image:
        offset = 18 if format == "pdf" else image.width // 4
        assert image.getpixel((image.width // 2 - offset, image.height // 2)) == pytest.approx((255, 0, 0), abs=10)
        assert image.getpixel((image.width // 2 + offset, image.height // 2)) == pytest.approx((0, 0, 255), abs=10)


def test_export_distinguishes_layout_sizes_and_uses_pdf_points_for_invalid_sizes(authenticated_client):
    page = Page(size=(200, 120), rects=[((65, 35, 85, 45), (1, 0, 0)), ((130, 70, 170, 90), (0, 0, 1))])
    sizes = ["400,240", "200,120", "0,240", "400,-1", "nan,240", "400,inf", "bad,240", "400"]
    tags = "".join(
        f'<img src="#pdf-figure" data-pdf-page="0" data-pdf-bbox="130,70,170,90" data-pdf-page-size="{size}">'
        for size in sizes
    )
    with patch("app.paper_reader.export_service.read_document_pdf_bytes", return_value=make_pdf([page])):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={"title": "Layout sizes", "task_id": "task-paper", "html": f"<html><body>{tags}</body></html>"},
        )
    assert response.status_code == 200
    assert "data-pdf-" not in response.text
    images = _extract_data_uris(response.text)
    assert len(images) == len(sizes)
    for index, data in enumerate(images):
        with Image.open(BytesIO(data)) as image:
            expected = (255, 0, 0) if index == 0 else (0, 0, 255)
            assert image.getpixel((image.width // 2, image.height // 2)) == pytest.approx(expected, abs=10)


def test_export_paper_reader_html_falls_back_to_file_storage_when_pdf_missing(authenticated_client):
    png_bytes = b"\x89PNG\r\n\x1a\nfallback-image"

    with (
        patch("app.paper_reader.export_service.read_document_pdf_bytes", side_effect=FileNotFoundError("no-pdf")),
        patch("app.paper_reader.export_service.read_document_file_bytes", return_value=png_bytes) as read_file,
    ):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Legacy Paper",
                "task_id": "legacy-paper",
                "html": (
                    "<!doctype html><html><body>"
                    '<img src="/api/paper_reader/task/legacy-paper/file/images/legacy.png" '
                    'data-pdf-page="0" data-pdf-bbox="10,10,100,100" data-pdf-page-size="400,240" alt="Legacy">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 200
    assert 'src="data:image/png;base64,' in response.text
    assert "data-pdf-" not in response.text
    read_file.assert_called_once()


def test_export_paper_reader_html_returns_502_when_pdf_crop_invalid_and_no_fallback(authenticated_client):
    pdf_bytes = make_pdf([FIGURE_PAGE])

    with patch("app.paper_reader.export_service.read_document_pdf_bytes", return_value=pdf_bytes):
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Bad Crop Paper",
                "task_id": "task-paper",
                "html": (
                    "<!doctype html><html><body>"
                    '<img src="#pdf-figure" data-pdf-page="99" data-pdf-bbox="100,100,244,172" alt="Missing">'
                    "</body></html>"
                ),
            },
        )

    assert response.status_code == 502
    assert response.json()["detail"] == "Failed to embed one or more paper images"


def test_export_paper_reader_html_does_not_read_pdf_when_no_pdf_crop_images(authenticated_client):
    with patch("app.paper_reader.export_service.read_document_pdf_bytes") as read_pdf:
        response = authenticated_client.post(
            "/api/paper_reader/export/html",
            json={
                "title": "Text Only",
                "task_id": "task-paper",
                "html": "<!doctype html><html><body><p>Hello</p></body></html>",
            },
        )

    assert response.status_code == 200
    read_pdf.assert_not_called()
