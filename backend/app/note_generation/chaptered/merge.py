"""Deterministic merge of chapter markdown into one note.

``merge_chapters`` is pure: one ``# {lecture_title}``, then each chapter in
outline order with normalized headings, boundary-duplicate citations removed
and ``[[ch:N]]`` resolved to links to the target chapter's H2. ``merge_chapter``
returns one chapter's section exactly as it appears in that merge.
``finalize_note`` then runs the production LaTeX-delimiter and image-reference
conversions once on the whole note.
"""

import re
from collections import Counter
from collections.abc import Mapping

from app.note_generation.chaptered.models import Outline
from app.note_generation.chaptered.source_index import canonical_slide_key
from app.shared.source_markers import strip_marker_closers

CITATION = re.compile(r"\*slides-\[[0-9a-fA-F]{8}_\d+\]|\*frames-\[\d{2,3}:\d{2}\]")
_EMPTY_ITEM = re.compile(r"[ \t]*[-*][ \t]*")
_FENCE = re.compile(r"^\s*(```|~~~)")
_HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
# A reference with its lead-in word and, when parenthesised, the brackets; the whole match goes when dropped.
_CH_REF = re.compile(
    r"(?P<open>[（(]\s*)?(?P<lead>(?:见|参见|详见|参考|see|See)\s*)?\[\[ch:(?P<id>\d+)\]\](?P<close>(?(open)\s*[）)]))"
)


def _outside_fences(lines: list[str]) -> list[bool]:
    inside, flags = False, []
    for line in lines:
        if _FENCE.match(line):
            flags.append(False)
            inside = not inside
        else:
            flags.append(not inside)
    return flags


def normalize_headings(markdown: str, title: str) -> str:
    """H1 lines become H2; a chapter that does not open with an H2 gets ``## {title}``."""
    lines = markdown.strip().splitlines()
    for i, (line, plain) in enumerate(zip(lines, _outside_fences(lines), strict=True)):
        if plain and re.match(r"^#\s", line):
            lines[i] = "#" + line
    first = next((ln for ln in lines if ln.strip()), "")
    if not first.startswith("## "):
        lines = [f"## {title}", "", *lines]
    return "\n".join(lines).strip()


def _cut(text: str, match: re.Match) -> str:
    """Remove one citation; a list item left empty goes with it."""
    start = text.rfind("\n", 0, match.start()) + 1
    end = text.find("\n", match.end())
    end = len(text) if end < 0 else end + 1
    line = text[start : match.start()] + text[match.end() : end]
    return text[:start] + ("" if _EMPTY_ITEM.fullmatch(line.rstrip("\n")) else line) + text[end:]


def _citation_slide_key(citation: str, aliases: Mapping[str, str]) -> str | None:
    if not citation.lower().startswith("*slides-["):
        return None
    return canonical_slide_key(citation[len("*slides-[") : -1], aliases).lower()


def _citation_identity(citation: str, aliases: Mapping[str, str]) -> str:
    key = _citation_slide_key(citation, aliases)
    return f"*slides-[{key}]" if key is not None else citation.lower()


def drop_boundary_duplicate(
    previous: str,
    current: str,
    current_keys: set[str],
    aliases: Mapping[str, str] | None = None,
) -> tuple[str, str]:
    """When ``current``'s first citation repeats ``previous``'s last one, keep only the owner's copy.

    ``current_keys`` are the current chapter's ``slide_keys``: a slide it owns loses the previous
    chapter's copy; any other citation (a context page, a frame) loses the current chapter's copy.
    Slide citations compare and match ownership through ``aliases`` on their canonical current hash.
    """
    aliases = aliases or {}
    last = list(CITATION.finditer(previous))
    first = CITATION.search(current)
    if not (
        last
        and first
        and _citation_identity(first.group(0), aliases) == _citation_identity(last[-1].group(0), aliases)
    ):
        return previous, current
    key = _citation_slide_key(first.group(0), aliases)
    owned = {canonical_slide_key(k, aliases).lower() for k in current_keys}
    if key is not None and key in owned:
        return _cut(previous, last[-1]), current
    return previous, _cut(current, first)


def github_slug(text: str, seen: Counter) -> str:
    """GitHub-style heading anchor: lowercase, punctuation removed, spaces to ``-``, ``-N`` for repeats."""
    base = re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")
    slug = base if not seen[base] else f"{base}-{seen[base]}"
    seen[base] += 1
    return slug


def _merged_bodies(
    outline: Outline,
    chapters: dict[int, str],
    report: dict,
    aliases: Mapping[str, str] | None = None,
) -> list[tuple[int, str]]:
    """Every chapter body in outline order, with headings normalized, boundary duplicates removed and refs resolved."""
    report.update(dropped_citations=0, resolved_refs=0, dropped_refs=0)
    bodies: list[tuple[int, str]] = []
    for c in outline.chapters:
        body = normalize_headings(strip_marker_closers(chapters.get(c.id, "")), c.title)
        if bodies:
            previous, deduped = drop_boundary_duplicate(
                bodies[-1][1], body, set(c.slide_keys), aliases=aliases
            )
            report["dropped_citations"] += (previous, deduped) != (bodies[-1][1], body)
            bodies[-1], body = (bodies[-1][0], previous), deduped
        bodies.append((c.id, body))

    # Anchors follow every heading of the final document, in order, so repeated titles get GitHub's -N suffixes.
    seen: Counter = Counter()
    github_slug(outline.lecture_title, seen)
    anchors: dict[int, tuple[str, str]] = {}
    for cid, body in bodies:
        body_lines = body.splitlines()
        for j, (line, plain) in enumerate(zip(body_lines, _outside_fences(body_lines), strict=True)):
            if plain and (m := _HEADING.match(line)):
                slug = github_slug(m.group(2), seen)
                if j == 0:
                    anchors[cid] = (m.group(2), slug)

    def resolve(cid: int, body: str) -> str:
        def link(m: re.Match) -> str:
            target = int(m.group("id"))
            if target in anchors and target < cid:
                report["resolved_refs"] += 1
                text, slug = anchors[target]
                return f"{m.group('open') or ''}{m.group('lead') or ''}[{text}](#{slug}){m.group('close')}"
            report["dropped_refs"] += 1
            return ""

        lines = body.splitlines()
        return "\n".join(
            _CH_REF.sub(link, line) if plain else line
            for line, plain in zip(lines, _outside_fences(lines), strict=True)
        )

    return [(cid, resolve(cid, body)) for cid, body in bodies]


def merge_chapters(
    outline: Outline,
    chapters: dict[int, str],
    report: dict | None = None,
    *,
    aliases: Mapping[str, str] | None = None,
) -> str:
    """Assemble the note; ``report`` receives ``dropped_citations`` and ``dropped_refs`` / ``resolved_refs``.

    ``aliases`` maps replaced PDF hashes to the current hash for canonical boundary dedupe.
    """
    report = report if report is not None else {}
    parts = [
        f"# {outline.lecture_title}",
        *(body for _, body in _merged_bodies(outline, chapters, report, aliases=aliases)),
    ]
    return "\n\n".join(parts).strip() + "\n"


def merge_chapter(
    outline: Outline,
    chapters: dict[int, str],
    chapter_id: int,
    *,
    aliases: Mapping[str, str] | None = None,
) -> str:
    """The section ``merge_chapters`` would produce for ``chapter_id`` (its H2 through the end of the chapter)."""
    bodies = dict(_merged_bodies(outline, chapters, {}, aliases=aliases))
    return bodies[chapter_id].strip() + "\n"


def finalize_note(markdown: str, task_folder: str, convert_images: bool = True) -> str:
    """Production conversions, once per note: ``\\(..\\)``/``\\[..\\]`` to ``$``/``$$``, then image references."""
    from app.note_generation.poml_note_generator import convert_latex_to_markdown_math

    markdown = convert_latex_to_markdown_math(markdown)
    if not convert_images:
        return markdown
    from app.note_generation.generate_note import convert_image_references

    return convert_image_references(markdown, task_folder)


def finalize_single_note(markdown: str, task_folder: str) -> str:
    """Prepare the single writer's Markdown for both storage and display."""
    from app.note_generation.chaptered.render_check import repair_without_model

    return repair_without_model(finalize_note(markdown, task_folder), task_folder)
