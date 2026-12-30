"""Check normalized paper pages against the source PDF and translations against the current layout."""

from typing import Any

from app.document_parsing.slides_validators import _error
from app.document_parsing.source_facts import pdf_info
from app.kernel.validation import Candidate, ValidationContext, ValidationIssue, ValidationReport, report_of, validator


def _page_count(ctx: ValidationContext) -> int | None:
    heads = ctx.store.list_heads(ctx.workspace, kind="source.paper")
    if len(heads) != 1:
        return None
    source = heads[0]
    return pdf_info(ctx, (source.content_ref or {}).get("path") or source.key)[1]


def _outside_page(bbox: Any, width: float, height: float) -> bool:
    if not isinstance(bbox, list) or len(bbox) != 4:
        return False
    try:
        left, top, right, bottom = map(float, bbox)
    except (ValueError, TypeError, OverflowError):
        return False
    return right <= 0 or bottom <= 0 or left >= width or top >= height


def _has_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


@validator("paper.layout")
def validate_layout(candidate: Candidate) -> ValidationReport:
    ctx = candidate.context
    count = ctx.memo("paper_page_count", lambda: _page_count(ctx))
    issues: list[ValidationIssue] = []
    if count is None:
        issues.append(
            ValidationIssue(code="source_unavailable", severity="warning", message="PDF page count is unavailable.")
        )

    pages = candidate.content["pages"]
    seen_pages: set[int] = set()
    seen_blocks: set[str] = set()
    text_blocks = 0
    for position, page in enumerate(pages):
        location = f"pages/{position}"
        index = page["pageIndex"]
        if index < 0 or (count is not None and index >= count):
            example = f"Use a page index from 0 to {count - 1}." if count else "Start at index 0."
            issues.append(_error("page_out_of_range", f"{location}/pageIndex", f"Invalid page index {index}.", example))
        if index in seen_pages:
            issues.append(
                _error("duplicate_page", f"{location}/pageIndex", f"Repeated page {index}.", "List each page once.")
            )
        seen_pages.add(index)

        for offset, block in enumerate(page["blocks"]):
            if not isinstance(block, dict):
                continue
            block_location = f"{location}/blocks/{offset}"
            block_id = block.get("id")
            if isinstance(block_id, str):
                if block_id in seen_blocks:
                    issues.append(
                        _error(
                            "duplicate_block",
                            f"{block_location}/id",
                            f"Repeated block {block_id}.",
                            "Use a unique id per block.",
                        )
                    )
                seen_blocks.add(block_id)
            if _has_text(block.get("text")) or _has_text(block.get("markdown")):
                text_blocks += 1
            if _outside_page(block.get("bbox"), page["width"], page["height"]):
                issues.append(
                    _error(
                        "block_outside_page",
                        f"{block_location}/bbox",
                        "Block lies outside the page.",
                        "Use a box overlapping the page.",
                    )
                )
    if not text_blocks:
        issues.append(_error("empty_artifact", "pages", "Layout contains no text.", "Include at least one text block."))
    return report_of(issues, {"pages": len(pages), "pdf_pages": count, "text_blocks": text_blocks})


def _layout_ids(ctx: ValidationContext) -> set[str] | None:
    heads = ctx.store.list_heads(ctx.workspace, kind="paper.layout")
    if len(heads) != 1:
        return None
    try:
        layout = ctx.store.read_json(heads[0], migrate=False)
    except ValueError:
        return None
    if layout is None:
        return None
    return {
        block["id"]
        for page in layout["pages"]
        for block in page["blocks"]
        if isinstance(block, dict) and isinstance(block.get("id"), str)
    }


@validator("paper.translation")
def validate_translation(candidate: Candidate) -> ValidationReport:
    ctx = candidate.context
    known = ctx.memo("paper_layout_ids", lambda: _layout_ids(ctx))
    issues: list[ValidationIssue] = []
    if known is None:
        issues.append(
            ValidationIssue(code="source_unavailable", severity="warning", message="Paper layout is unavailable.")
        )

    # The translation service places completed replies in blocks, including table cells under their parent id.
    blocks = candidate.content["blocks"]
    for block_id, block in blocks.items():
        location = f"blocks/{block_id}"
        if not _has_text(block.get("translated_text")):
            issues.append(
                _error(
                    "empty_translation",
                    f"{location}/translated_text",
                    "Translation is empty.",
                    "Provide the translated text.",
                )
            )
        if known is not None and block_id.partition(":cell:")[0] not in known:
            issues.append(
                ValidationIssue(
                    code="unknown_block",
                    severity="warning",
                    location=location,
                    message="Block is absent from the current layout.",
                )
            )
    return report_of(issues, {"blocks": len(blocks)})
