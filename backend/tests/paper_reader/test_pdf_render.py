import base64
from io import BytesIO
from unittest.mock import patch

import pytest
from PIL import Image, ImageChops

from app.paper_reader.pdf_render import render_paper_reader_pdf
from app.shared.pdf import open_pdf


def _red_box(image: Image.Image) -> tuple[int, int, int, int]:
    red = ImageChops.subtract(image.getchannel("R"), image.getchannel("G"))
    box = red.getbbox()
    assert box is not None
    return box


def _assert_inside_margins(page: Image.Image):
    box = ImageChops.invert(page).getbbox()
    assert box is not None
    # Allow one pixel for rounding at each edge when rendering at 72 dpi.
    left, top, right, bottom = box
    assert min(left, top, page.width - right, page.height - bottom) >= 41


@pytest.mark.parametrize("url", ["file:///etc/passwd", "http://127.0.0.1/", "https://example.com/", "local.png"])
def test_export_ignores_external_resources_and_attachments(url, caplog):
    html = f"""
        <link rel="stylesheet" href="{url}">
        <link rel="attachment" href="{url}">
        <style>@import url("{url}");</style>
        <p>safe</p><img src="{url}">
        <svg width="50" height="50" xmlns="http://www.w3.org/2000/svg">
          <image href="{url}" width="50" height="50"/>
        </svg>
    """
    # Record actual I/O attempts below the protocol filter, including nested SVG requests.
    with patch("urllib.request.OpenerDirector.open", side_effect=OSError) as opener:
        pdf = render_paper_reader_pdf(html)
    opener.assert_not_called()
    assert not [record for record in caplog.records if record.name.startswith("weasyprint")]
    with open_pdf(pdf) as document:
        assert "safe" in document.text(0)


def test_render_paginates_a_tall_row_without_losing_cells():
    cells = "".join("<td>" + " ".join(f"c{col}w{i}" for i in range(80)) + "</td>" for col in range(8))
    html = f"<p>before</p><table><tr><td>head</td></tr><tr>{cells}</tr><tr><td>tail</td></tr></table><p>after</p>"
    with open_pdf(render_paper_reader_pdf(html)) as document:
        assert document.page_count > 1
        pages = [document.text(i) for i in range(document.page_count)]
        assert "before" in pages[0] and "head" in pages[0]
        assert "tail" in pages[-1] and "after" in pages[-1]
        words = " ".join(pages).split()
        assert {f"c{col}w{i}" for col in range(8) for i in range(80)} <= set(words)


def test_render_fits_a_tall_image_with_its_caption():
    png = BytesIO()
    Image.new("RGB", (300, 3000), "red").save(png, format="PNG")
    src = "data:image/png;base64," + base64.b64encode(png.getvalue()).decode()
    html = f'<p>intro</p><figure><img src="{src}"><figcaption>caption</figcaption></figure>'
    with open_pdf(render_paper_reader_pdf(html)) as document:
        assert document.page_count == 1
        assert "caption" in document.text(0)
        page = document.render(0, scale=1)
        _assert_inside_margins(page)
        left, top, right, bottom = _red_box(page)
        assert 600 < bottom - top < 700
        assert (bottom - top) / (right - left) == pytest.approx(10, rel=0.03)


def test_render_aligns_implicitly_closed_cells_spanning_rows_and_columns():
    html = '<table><tr><td rowspan="2">M<td colspan="2">M<tr><td>M<td>M<tr><td>M<td>M<td>M</table>'
    with open_pdf(render_paper_reader_pdf(html)) as document:
        page = document.render(0, scale=1)

    # Project the dark glyphs onto each axis, excluding the light table borders.
    ink = page.convert("L").point(lambda p: 255 if p < 128 else 0)
    _, rows = ink.getprojection()
    lines = []
    for y in range(1, page.height):
        if rows[y] and not rows[y - 1]:
            columns, _ = ink.crop((0, y, page.width, y + 6)).getprojection()
            lines.append([x for x in range(1, page.width) if columns[x] and not columns[x - 1]])
    first, second, third = lines
    assert len(third) == 3
    assert first == third[:2]
    assert second == third[1:]


def test_render_keeps_identifiers_whole_below_a_spanning_header():
    url = "https://example.com/" + "w" * 240
    html = f"""
        <table>
          <tr><th colspan="5">Top Leaderboard Systems (Dec 10th, 2018)</th></tr>
          <tr><td>BERTLARGE(Single)</td><td>78.7</td><td>81.9</td><td>80.1</td><td>82.0</td></tr>
          <tr><td>Notes</td><td colspan="4">{"Score on the development set. " * 6}</td></tr>
        </table>
        <table><tr><td><a href="{url}">{url}</a></td><td>123.45</td></tr></table>
    """
    with open_pdf(render_paper_reader_pdf(html)) as document:
        text = document.text(0)
        assert "BERTLARGE(Single)" in text
        assert "123.45" in text
        assert url in "".join(text.split())
        _assert_inside_margins(document.render(0, scale=1))


def test_render_wraps_wide_tables_words_and_links_inside_a4():
    labels = ("Defense", "ASR@3", "99.56", "(CSQA)", "AUC", "100.00", "(PoisonRAG)")
    row = "<tr>" + "".join(f"<td><p>{label}</p>" for label in labels * 2) + "</tr>"
    url = "https://example.com/" + "w" * 240
    html = f'<table>{row}{row}</table><p>{"X" * 300}</p><a href="{url}">{url}</a>'
    with open_pdf(render_paper_reader_pdf(html)) as document:
        assert document.page_count == 1
        assert document.page_size(0) == pytest.approx((595.28, 841.89), abs=0.1)
        _assert_inside_margins(document.render(0, scale=1))
        text = "".join(document.text(0).split())
        assert text.count("PoisonRAG") == 4
        assert "X" * 300 in text
        assert url in text


def test_render_wraps_rows_that_exceed_the_page_even_at_minimum_font_size():
    html = "<table><tr>" + "<td>中文Q" * 100 + "</table>"
    with open_pdf(render_paper_reader_pdf(html)) as document:
        assert document.text(0).count("Q") == 100
        _assert_inside_margins(document.render(0, scale=1))


def test_render_preserves_nested_tables_and_bounds_extreme_spans():
    html = """
        <table><tr><td rowspan="2">outer<table><tr><td>in1<td>in2</table><td>first<tr><td>last</table>
        <table><tr><td colspan="100000" rowspan="100000">start<td>end</table>
    """
    with open_pdf(render_paper_reader_pdf(html)) as document:
        text = document.text(0)
        for word in ("outer", "in1", "in2", "first", "last", "start", "end"):
            assert word in text
        _assert_inside_margins(document.render(0, scale=1))


@pytest.mark.parametrize("in_table", [False, True])
def test_render_draws_wide_svg_and_places_its_number_at_the_right(in_table):
    svg = (
        b'<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="100">'
        b'<rect width="1000" height="100" fill="red"/></svg>'
    )
    src = "data:image/svg+xml;base64," + base64.b64encode(svg).decode()
    formula = f"""
        <div class="export-math-display">
          <img class="export-math-display-image" style="width:98em;height:9.8em" src="{src}">
          <span class="export-math-tag">(12)</span>
        </div>
    """
    body = f"<table><tr><td>{formula}</td></tr></table>" if in_table else formula
    html = "<style>.export-math-tag { float: right; margin-left: 0.75em }</style>" + body
    with open_pdf(render_paper_reader_pdf(html)) as document:
        assert "(12)" in document.text(0)
        page = document.render(0, scale=1)
        _assert_inside_margins(page)
        left, top, right, bottom = _red_box(page)
        assert right - left > 400
        tag = page.crop((right, top, page.width, bottom)).convert("L").point(lambda p: 255 if p < 128 else 0).getbbox()
        assert tag is not None
        assert 540 < right + tag[2] <= 554


def test_render_mixed_language_headings_and_body():
    html = '<h1 lang="en">Study</h1><p lang="zh-CN">论文</p><p lang="ja">日本語のテスト</p><p lang="ko">한국어</p>'
    with open_pdf(render_paper_reader_pdf(html)) as document:
        text = document.text(0)
        for label in ("Study", "论文", "日本語のテスト", "한국어"):
            assert label in text
