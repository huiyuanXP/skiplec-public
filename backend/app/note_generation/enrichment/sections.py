"""Split a note into H2 chapters and guard the content enrichment must keep (citations, images).

``split_note`` is lossless: ``assemble_note(head, [c.text for c in chapters])`` returns the input.
"""

import re
from collections import Counter
from dataclasses import dataclass

MIN_KEPT_RATIO = 0.95  # an enriched chapter is at least this long relative to the original
_WRAPPING_FENCE = re.compile(r"^\s*```(?:markdown|md)?\s*\n(.*)\n```\s*$", re.S)

_H2 = re.compile(r"^## (?!#)(.*\S)\s*$")
_FENCE = re.compile(r"^\s*(```|~~~)")
_SPAN = re.compile(r"<span\b[^>]*\bdata-citation\b[^>]*>\s*</span>", re.I)
_ATTR = re.compile(r'\bdata-(hash|page)="([^"]*)"')
_IMAGE = re.compile(r"!\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)")
_RAW_CITATION = re.compile(r"\*(?:slides|frames|ref)-\[[^\]]+\]")


@dataclass
class NoteChapter:
    index: int  # 1-based H2 order
    heading: str  # the "## ..." line, "" for a note without H2
    title: str  # heading text without "## "
    text: str  # from the heading line up to the next H2 (or the end), verbatim


@dataclass
class NoteSections:
    head: str  # H1 and preamble before the first H2, verbatim
    chapters: list[NoteChapter]


def split_note(markdown: str) -> NoteSections:
    """Split at H2 headings outside fenced code; a note without H2 is one untitled chapter after the H1."""
    lines = markdown.splitlines(keepends=True)
    starts: list[int] = []
    in_fence = False
    for i, line in enumerate(lines):
        if _FENCE.match(line):
            in_fence = not in_fence
        elif not in_fence and _H2.match(line.rstrip("\n")):
            starts.append(i)
    if not starts:
        h1 = next((i for i, line in enumerate(lines) if line.startswith("# ")), None)
        cut = 0 if h1 is None else h1 + 1
        while cut < len(lines) and not lines[cut].strip():
            cut += 1
        body = "".join(lines[cut:])
        chapters = [NoteChapter(index=1, heading="", title="", text=body)] if body.strip() else []
        return NoteSections(head="".join(lines[:cut]), chapters=chapters)
    chapters = []
    for n, start in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        heading = lines[start].rstrip("\n")
        chapters.append(
            NoteChapter(
                index=n + 1,
                heading=heading,
                title=_H2.match(heading).group(1).strip(),  # type: ignore[union-attr]
                text="".join(lines[start:end]),
            )
        )
    return NoteSections(head="".join(lines[: starts[0]]), chapters=chapters)


def assemble_note(head: str, chapter_texts: list[str]) -> str:
    return head + "".join(chapter_texts)


def protected_items(markdown: str) -> Counter:
    """Citation spans (by hash and page), image targets and raw citation markers, with multiplicity."""
    items: Counter = Counter()
    for span in _SPAN.findall(markdown):
        attrs = dict(_ATTR.findall(span))
        items[f"cite:{attrs.get('hash', '')}:{attrs.get('page', '')}"] += 1
    for target in _IMAGE.findall(markdown):
        items[f"img:{target}"] += 1
    for marker in _RAW_CITATION.findall(markdown):
        items[f"raw:{marker}"] += 1
    return items


def missing_protected(original: str, enriched: str) -> list[str]:
    """Items of ``original`` that ``enriched`` no longer contains as often."""
    return sorted((protected_items(original) - protected_items(enriched)).elements())


def cited_slide_keys(markdown: str) -> list[str]:
    """Slide keys (``{hash}_{NNN}``) of the citation spans in ``markdown``, first occurrence order."""
    keys: list[str] = []
    for span in _SPAN.findall(markdown):
        attrs = dict(_ATTR.findall(span))
        if attrs.get("hash") and attrs.get("page", "").isdigit():
            key = f"{attrs['hash']}_{int(attrs['page']):03d}"
            if key not in keys:
                keys.append(key)
    return keys


def clean_reply(reply: str, heading: str) -> str:
    """Unwrap a fenced reply and make ``heading`` (the user's H2) its first line."""
    text = reply.strip()
    if m := _WRAPPING_FENCE.match(text):
        text = m.group(1).strip()
    if not heading:
        return text
    lines = text.splitlines()
    first_h2 = next((i for i, line in enumerate(lines) if line.startswith("## ")), None)
    if first_h2 is not None and first_h2 <= 2:
        lines = lines[first_h2 + 1 :]
    return "\n".join([heading, *lines]).strip()


def problems(original: str, enriched: str) -> list[str]:
    found = []
    if missing := missing_protected(original, enriched):
        found.append("这些引用或图片丢失了，必须原样保留：" + ", ".join(missing))
    if len(enriched.strip()) < MIN_KEPT_RATIO * len(original.strip()):
        found.append(
            f"正文从 {len(original.strip())} 字缩短到 {len(enriched.strip())} 字；原有内容必须逐句保留，只能增加。"
        )
    return found
