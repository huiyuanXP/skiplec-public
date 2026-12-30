import pytest

from app.notes.note_helpers import _strip_google_fonts


@pytest.mark.parametrize(
    "request_markup",
    [
        '<link rel="preconnect" href="https://fonts.googleapis.com">',
        '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
        '<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500&display=swap" rel="stylesheet">',
        "<link rel='stylesheet' href='//fonts.googleapis.com/css?family=Inter' />",
        "<LINK\n  REL=preload\n  AS=font\n  HREF=https://fonts.gstatic.com/s/inter/v1/a.woff2>",
        '<link data-href="x" title="a > b" href="http://fonts.googleapis.com/css?family=Inter">',
    ],
)
def test_google_font_links_are_removed(request_markup: str) -> None:
    assert _strip_google_fonts(f"<head>\n  {request_markup}\n</head>") == "<head>\n  \n</head>"


@pytest.mark.parametrize(
    "rule",
    [
        "@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500&display=swap');",
        '@import url("//fonts.googleapis.com/css?family=Inter") screen;',
        "@IMPORT url( https://fonts.googleapis.com/css?family=Inter );",
        '@import "https://fonts.googleapis.com/css?family=Inter";',
    ],
)
def test_google_font_imports_are_removed_from_style_elements(rule: str) -> None:
    html = f'<style media="all">{rule} body {{ color: red; }}</style>'

    assert _strip_google_fonts(html) == '<style media="all"> body { color: red; }</style>'


@pytest.mark.parametrize(
    "content",
    [
        "<!DOCTYPE html>\r\n<html>\r\n<head><link rel=stylesheet href='own.css'>\r\n"
        "<style>@import url(theme.css); body { font-family: Inter, sans-serif; }</style></head>\r\n"
        "<body>中文 <a href='https://fonts.googleapis.com'>Google Fonts</a></body></html>\r\n",
        '<link rel="stylesheet" href="https://fonts.googleapis.com.example.org/css">',
        '<link rel="stylesheet" href="own.css?from=https://fonts.googleapis.com">',
        "<script>const tag = '<link href=\"https://fonts.googleapis.com/css\">'</script>",
        '<!-- <link href="https://fonts.googleapis.com/css"> -->',
        "<p>@import url(https://fonts.googleapis.com/css);</p>",
        "<link " * 2000,
    ],
)
def test_content_without_google_font_requests_is_unchanged(content: str) -> None:
    assert _strip_google_fonts(content) == content
