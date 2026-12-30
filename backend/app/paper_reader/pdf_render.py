"""Print self-contained PaperReader HTML with WeasyPrint."""

import logging
import threading
from xml.etree.ElementTree import Element

# Bound peak memory when several long papers are exported at once.
_RENDER_LOCK = threading.Lock()

_PRINT_CSS = """
@page { size: A4 !important; margin: 42pt !important }
body, [lang], h1, h2, h3, h4, h5, h6 {
  font-family: "Liberation Sans", "WenQuanYi Micro Hei", sans-serif !important;
}
body {
  font-size: 10.5pt !important;
  line-height: 1.55 !important;
  color: #1f2937;
  max-width: none !important;
  margin: 0 !important;
  padding: 0 !important;
  overflow-wrap: anywhere;
}
h1, h2, h3 { color: #111827; margin: 1.2em 0 0.45em }
p { margin: 0 0 0.7em }
pre { white-space: pre-wrap }
.export-block { margin: 0 0 0.9em !important }
.source { margin-bottom: 0.25em !important }
.translation { color: #374151; margin-top: 0.2em !important }
table { border-collapse: collapse; width: 100%; margin: 0.75em 0 !important }
/* Keep labels and values together when the row fits on one page. */
tr { break-inside: avoid }
th, td {
  border: 0.6pt solid #d1d5db !important;
  padding: 4pt 5pt !important;
  vertical-align: top;
  white-space: normal !important;
  /* Whole words determine the minimum width of each column. */
  overflow-wrap: break-word !important;
}
th { background: #f3f4f6 }
/* Explicit formula widths would set a minimum width for the whole column. */
table img { width: auto !important }
/* Limit the influence of long URLs on the space left for numeric columns. */
table[data-break-words] :is(th, td) { overflow-wrap: anywhere !important; max-width: 30em }
table[data-wide] > * > tr > :is(th, td) { padding: 2pt 1.5pt !important }
/* Wrap exceptionally wide rows once a column can barely fit a single CJK character. */
table[data-wide="wrap"], table[data-wide="wrap"] > :is(thead, tbody, tfoot) { display: block }
table[data-wide="wrap"] > * > tr { display: grid; grid-template-columns: repeat(10, minmax(0, 1fr)) }
table[data-wide="wrap"] > * > tr > :is(th, td) { display: block }
td p:last-child, th p:last-child { margin-bottom: 0 }
figure { margin: 0.8em 0 !important; break-inside: avoid }
figcaption { color: #6b7280; font-size: 9pt !important }
/* Leave room for the caption on the same A4 page. */
img { max-width: 100% !important; max-height: 644pt !important; height: auto !important }
.export-math-display { position: relative; text-align: center; break-inside: avoid }
.export-math-display:has(> .export-math-tag) { padding: 0 7% }
.export-math-display img { vertical-align: middle }
.export-math-tag {
  float: none !important;
  position: absolute;
  top: 50%;
  right: 0;
  transform: translateY(-50%);
  margin: 0 !important;
}
"""


def _span(element: Element, name: str, *, remaining_rows: int = 1) -> int:
    if name not in element.attrib:
        return 1
    try:
        value = int(element.attrib[name])
    except ValueError:
        value = 1
    # A zero rowspan covers the rest of its row group.
    value = min(100, max(1, value or remaining_rows))
    element.set(name, str(value))
    return value


def _prepare_tables(root: Element) -> None:
    for tag in ("col", "colgroup"):
        for element in root.iter(tag):
            _span(element, "span")
    for table in root.iter("table"):
        columns = 0
        for section in table:
            # Each row group has its own grid, including cells spanning down from earlier rows.
            occupied_until: dict[int, int] = {}
            rows = section.findall("tr")
            for index, row in enumerate(rows):
                column = 0
                for cell in row:
                    if cell.tag not in ("th", "td"):
                        continue
                    while occupied_until.get(column, 0) > index:
                        column += 1
                    end = column + _span(cell, "colspan")
                    height = _span(cell, "rowspan", remaining_rows=len(rows) - index)
                    if height > 1:
                        for position in range(column, end):
                            occupied_until[position] = index + height
                    column = end
                columns = max(columns, column)
        if columns > 8:
            table.set("data-wide", "wrap" if columns > 48 else "")
            size = max(6, 80 / columns)
            table.set("style", f"{table.get('style', '')}; font-size: {size:g}pt !important")


def render_paper_reader_pdf(html: str) -> bytes:
    # Lambda images that import the routes may lack Pango.
    from weasyprint import CSS, HTML
    from weasyprint.urls import URLFetcher

    with _RENDER_LOCK:
        # Blocked resources (including the HTML export's CDN stylesheet) are expected.
        logger = logging.getLogger("weasyprint")
        level = logger.level
        logger.setLevel(logging.CRITICAL)
        try:
            # A base lets relative @imports reach the fetcher instead of aborting CSS parsing.
            document = HTML(string=html, base_url="about:blank", url_fetcher=URLFetcher(allowed_protocols={"data"}))
            _prepare_tables(document.etree_element)
            stylesheets = [CSS(string=_PRINT_CSS)]
            layout = document.render(stylesheets=stylesheets)
            # Only tables whose words exceed the available space need narrower columns.
            overflow = False
            for page in layout.pages:
                area = page._page_box
                right = area.content_box_x() + area.width
                for box in area.descendants():
                    if box.element_tag == "table" and box.position_x + box.border_width() > right + 0.01:
                        box.element.set("data-break-words", "")
                        overflow = True
            if overflow:
                layout = document.render(stylesheets=stylesheets)
            return layout.write_pdf()
        finally:
            logger.setLevel(level)
