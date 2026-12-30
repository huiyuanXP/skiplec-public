"""Validate a final Markdown note against the current read-only source snapshot."""

import math
import re
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from functools import partial
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

from markdown_it import MarkdownIt
from markdown_it.token import Token

from app.document_parsing import source_facts
from app.kernel.artifact_schemas import ArtifactSchemaError
from app.kernel.artifacts import _head_is_stale, _lineage_inputs, read_json_artifact
from app.kernel.operations import OperationError
from app.kernel.validation import (
    Candidate,
    ValidationContext,
    ValidationIssue,
    ValidationReport,
    ValidationUnavailable,
    report_of,
    validator,
)
from app.note_generation.acceptance_thresholds import THRESHOLDS as T
from app.note_generation.chaptered.render_check import (
    PROTECTED_SPAN,
    CheckedNote,
    Citation,
    CitationSources,
    check_markdown,
    citation_sources,
    iter_citations,
)
from app.note_generation.chaptered.source_index import canonical_slide_key
from app.note_generation.step_inputs import NoteSources, load_note_sources
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import StorageReadError, UniversalFileHandler

_EXAMPLES = {
    "katex": r"$\frac{a}{b}$",
    "multiline_display_math": "$$x^2 + y^2 = z^2$$",
    "leftover_delimiter": "$x + y$",
    "unclosed_fence": "```python\nprint(1)\n```",
    "odd_dollar": r"Price: \$5",
    "table_columns": "| A | B |\n|---|---|\n| 1 | 2 |",
    "invalid_timestamp": "[00:00]",
    "too_many_citations": "Explain each point beside its own citation.",
}
_MARKDOWN = MarkdownIt("commonmark").enable("table")
_HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_KANA = re.compile(r"[ぁ-ゖァ-ヺｦ-ﾝ]")
_HANGUL = re.compile(r"[가-힣ㄱ-ㅎㅏ-ㅣ]")
_STOP = frozenset(
    "the and for from with are was were that this these those you your have has had can will may "
    "not but into its our their they which when where how what all each also than then use using".split()
)
Metrics = dict[str, float | int | None]


def _page_text(ctx: ValidationContext) -> dict[str, str] | None:
    try:
        result = read_json_artifact(ctx.folder, "slides.page_text", "all_pages", migrate=False)
    except (ArtifactSchemaError, StorageReadError):
        # Only unreadable text from a current source should block scoring.
        head = ctx.store.head(ctx.workspace, "slides.page_text", "all_pages")
        extracted = None
    else:
        if result is None:
            return {}
        head, extracted = result
    if head and _lineage_inputs(head.input_lineage):
        heads = {(item.kind, item.key): item for item in source_facts.slide_heads(ctx)}
        if _head_is_stale(ctx.store, ctx.workspace, heads, head):
            return {}
    return extracted


def _current_pages(ctx: ValidationContext, pages: dict[str, str], aliases: dict[str, str]) -> dict[str, str]:
    if not pages:
        return {}
    limits = source_facts.deck_pages(ctx)
    current: dict[str, str] = {}
    for key, text in pages.items():
        canonical = canonical_slide_key(key.lower(), aliases)
        deck, _, page = canonical.rpartition("_")
        limit = source_facts.total_deck_pages(ctx) if deck == "page" else limits.get(deck)
        if limit is not None and (not page.isdecimal() or not 1 <= int(page) <= limit):
            continue
        if canonical == key or canonical not in current:
            current[canonical] = text
    return current


def _sources(ctx: ValidationContext) -> tuple[NoteSources, dict[str, str] | None]:
    try:
        sources = load_note_sources(ctx.folder, register=False)
    except OperationError as exc:
        if exc.code != "conflict":
            raise
        sources = NoteSources({}, {}, [], "", "", source_facts.deck_aliases(ctx), ())
    else:
        sources = replace(sources, aliases=source_facts.deck_aliases(ctx, sources.aliases))
    extracted = _page_text(ctx)
    if extracted:
        extracted = _current_pages(ctx, extracted, sources.aliases)
    # Visual analysis can consolidate duplicate pages, so its keys define the coverage target.
    slides = _current_pages(ctx, sources.slides, sources.aliases)
    return replace(sources, slides=slides or extracted or {}), extracted


def note_sources(ctx: ValidationContext) -> tuple[NoteSources, dict[str, str] | None]:
    """Share one snapshot with scoring. Extracted text is {} when absent and None when unreadable."""
    return ctx.memo("note_sources", lambda: _sources(ctx))


def _references(
    ctx: ValidationContext, sources: NoteSources, extracted: dict[str, str] | None, markdown: str
) -> tuple[CitationSources, bool]:
    keys = sources.slides.keys() | (extracted or {}).keys()
    check_pdf = any(c.kind == "slide" for c in iter_citations(markdown))
    if check_pdf:
        # A real page is citable even when visual deduplication left it without text evidence.
        for deck, count in source_facts.deck_pages(ctx).items():
            keys.update(f"{deck}_{page:03}" for page in range(1, count + 1))
        if "page_" in markdown.lower() and (total := source_facts.total_deck_pages(ctx)):
            keys.update(f"page_{page:03}" for page in range(1, total + 1))
    duration = source_facts.recording_duration(ctx)
    if not duration and (sources.frames or sources.transcript):
        duration = sources.index(ctx.folder).duration_sec
    available = bool(keys or sources.frames or sources.transcript_content)
    if not available and not check_pdf:
        available = source_facts.has_decks(ctx)
    return citation_sources(keys, sources.frames, duration or None, sources.aliases), available


def _render_issues(
    checked: CheckedNote, sources: NoteSources, references: CitationSources, *, available: bool, unreadable_text: bool
) -> Iterator[ValidationIssue]:
    if unreadable_text or not available:
        yield ValidationIssue(
            code="source_unavailable",
            severity="warning",
            message="Could not read extracted slide text." if unreadable_text else "Source material is unavailable.",
        )
    remove = "Remove the citation and keep the explanation."
    examples = dict(_EXAMPLES, invalid_slide=remove, invalid_frame=remove)
    if slide := next(iter(sources.slides), None) or min(references.slide_keys, default=None):
        examples["invalid_slide"] = f"*slides-[{slide}]"
    if frame := next(iter(sources.frames), None):
        examples["invalid_frame"] = f"*frames-[{frame.removeprefix('frame_').replace('_', ':')}]"
    for block_id, findings in checked.issues.items():
        for finding in findings:
            code = finding["kind"]
            if not available and code in {"invalid_frame", "invalid_slide"}:
                continue
            yield ValidationIssue(
                code=code,
                severity="warning" if code in {"odd_dollar", "table_columns"} else "error",
                location=f"block {block_id}",
                message=finding["message"],
                source=finding["source"],
                example=examples.get(code),
            )


def _image_exists(ctx: ValidationContext, src: str) -> bool:
    if src.lower().startswith(("http://", "https://", "data:")) or src.startswith("/api/"):
        return True
    path = unquote(re.split(r"[?#]", src, maxsplit=1)[0]).replace("\\", "/")
    if re.match(r"^[a-zA-Z]:", path):
        return False
    # Pure lexical normalization retains traversal components for the shared workspace check.
    full = source_facts.reference_path(ctx, str(Path(path)))
    if full is None or not Path(full).resolve().is_relative_to(Path(ctx.folder).resolve()):
        return False
    return UniversalFileHandler.isfile(full)


_URL = re.compile(r"(?:https?://|www\.)[!-~]+", re.I)


class _Content(HTMLParser):
    """Collect visible prose separately from link labels, code and image locations."""

    def __init__(self, token: Token) -> None:
        super().__init__()
        self.images: list[str] = []
        self.text: list[str] = []
        self.has_text = False
        self.has_nonprose = False
        self.excluded: list[str] = []
        if token.type == "html_block":
            self.feed(token.content)
        for child in token.children or []:
            if child.type == "image":
                self.images.append(str(child.attrGet("src") or ""))
            elif child.type == "html_inline":
                self.feed(child.content)
            elif child.type == "link_open":
                self.excluded.append("a")
            elif child.type == "link_close":
                self.handle_endtag("a")
            elif child.type == "code_inline":
                self.has_text |= bool(child.content.strip())
            elif child.type == "text":
                self.handle_data(child.content)
            elif child.type in {"softbreak", "hardbreak"}:
                self.text.append("\n")
        self.prose = _URL.sub(" ", "".join(self.text))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"table", "pre", "math"}:
            self.has_nonprose = True
        if tag == "img":
            self.images.append(dict(attrs).get("src") or "")
        elif tag in {"a", "code", "pre"}:
            self.excluded.append(tag)

    def handle_endtag(self, tag: str) -> None:
        if self.excluded and self.excluded[-1] == tag:
            self.excluded.pop()
            self.text.append(" ")

    def handle_data(self, data: str) -> None:
        self.has_text |= bool(data.strip())
        if not self.excluded:
            self.text.append(data)


def _wrong_language(text: str, language: str) -> bool:
    name = language.strip().lower().replace("_", "-")
    if re.fullmatch(r"(zh|en|ja|ko)(-[a-z]+)+", name):
        name = name.split("-")[0]
    text = PROTECTED_SPAN.sub(" ", text)
    letters = sum(ch.isalpha() for ch in text)
    if letters < T.min_letters:
        return False
    if name in {"zh", "中文", "简体中文", "繁體中文", "chinese"}:
        return len(_HAN.findall(text)) / letters < T.min_han
    if name in {"en", "english", "英语", "英文"}:
        return len(_HAN.findall(text)) / letters > T.max_han_english
    if name in {"ja", "japanese", "日本語", "日语", "日文"}:
        return len(_KANA.findall(text)) / letters < T.min_kana
    if name in {"ko", "korean", "한국어", "韩语", "韩文"}:
        return len(_HANGUL.findall(text)) / letters < T.min_hangul
    return False


@dataclass
class _BlockEvidence:
    block_id: str
    citations: list[tuple[str, Citation]] = field(default_factory=list)
    text: str = ""
    letters: int = 0
    has_nonprose: bool = False


def _check_body(
    ctx: ValidationContext, blocks: list[str], evidence: list[_BlockEvidence], issues: list[ValidationIssue]
) -> None:
    """Parse the whole document for reference links, preserving render-block boundaries for comparison."""
    starts = []
    line = 0
    for markdown in blocks:
        starts.append(line)
        line += markdown.count("\n")
    prose: list[str] = []
    heading = ""
    has_heading = has_text = False
    pending: int | None = None

    def empty_section(line: int) -> ValidationIssue:
        return ValidationIssue(
            code="empty_section",
            severity="error",
            location=f"line {line}",
            message="This section needs content.",
            example="## Topic\n\nExplain the concept here.",
        )

    for token in _MARKDOWN.parse("".join(blocks)):
        line = token.map[0] + 1 if token.map else 1
        if token.type in {"fence", "code_block", "table_open"}:
            evidence[bisect_right(starts, line - 1) - 1].has_nonprose = True
        if token.type == "heading_open":
            heading = token.tag
            has_heading = True
            if heading in {"h1", "h2"}:
                if pending:
                    issues.append(empty_section(pending))
                pending = line if heading == "h2" else None
        elif token.type == "heading_close":
            heading = ""
        elif token.type in {"fence", "code_block"} and token.content.strip():
            has_text = True
            pending = None
        elif token.type in {"inline", "html_block"}:
            content = _Content(token)
            block = evidence[bisect_right(starts, line - 1) - 1]
            block.text += content.prose + "\n"
            block.has_nonprose |= content.has_nonprose or bool(content.images or PROTECTED_SPAN.search(content.prose))
            for src in content.images:
                if not ctx.memo(f"note_image:{src}", partial(_image_exists, ctx, src)):
                    issues.append(
                        ValidationIssue(
                            code="missing_image",
                            severity="error",
                            location=f"line {line}",
                            source=src,
                            message="Use an existing image in the task folder.",
                            example="![Diagram](images/diagram.png)",
                        )
                    )
            if not heading:
                block.letters += sum(ch.isalpha() for ch in content.prose)
                prose.append(content.prose)
                has_text |= content.has_text
                if content.has_text or content.images:
                    pending = None

    if pending:
        issues.append(empty_section(pending))
    if not has_text:
        issues.append(
            ValidationIssue(
                code="empty_note",
                severity="error",
                location="note",
                message="Write body text below the headings.",
                example="# Lecture\n\nExplain the main result.",
            )
        )
    if not has_heading:
        issues.append(
            ValidationIssue(code="no_headings", severity="warning", message="Add headings to organize the note.")
        )
    language = ctx.options.language
    if language and _wrong_language("\n".join(prose), language):
        issues.append(
            ValidationIssue(
                code="wrong_language",
                severity="error",
                location="note",
                message=f"Expected prose in {language}.",
                example=f"Write the explanations in {language} and keep formulas in LaTeX.",
            )
        )


def _skip_reasons(ctx: ValidationContext) -> dict[str, str]:
    result = read_json_artifact(ctx.folder, "note.outline", "outline", migrate=False)
    outline = result[1] if result else None
    keys = outline.get("skipped_keys") if isinstance(outline, dict) else None
    skipped = {key: "outline" for key in keys if isinstance(key, str)} if isinstance(keys, list) else {}
    return {**skipped, **ctx.options.skipped_pages}


def _page_coverage(
    ctx: ValidationContext, sources: NoteSources, cited: set[str], metrics: Metrics
) -> Iterator[ValidationIssue]:
    slides = sources.slides
    skipped = {canonical_slide_key(key.lower(), sources.aliases) for key in _skip_reasons(ctx)}
    skipped.update(key for key, text in slides.items() if sum(ch.isalnum() for ch in text) < T.min_page_chars)
    skipped = (skipped & slides.keys()) - cited
    required = len(slides) - len(skipped)
    coverage = len(cited) / required if required else None
    metrics.update(slide_pages=len(slides), cited_pages=len(cited), skipped_pages=len(skipped), page_coverage=coverage)
    if coverage is not None and coverage < T.page_warn:
        missing = [key for key in slides if key not in cited and key not in skipped]
        sample = ", ".join(missing[: T.missing_page_limit])
        yield ValidationIssue(
            code="low_page_coverage",
            severity="error" if coverage < T.page_reject else "warning",
            location="note",
            message=f"{len(missing)} pages need citations or skip reasons. Missing pages: {sample}",
            example=f"Explain the material *slides-[{missing[0]}] or give a skipped_pages reason.",
        )


def _transcript_coverage(sources: NoteSources, times: set[int]) -> float | None:
    # Merge half-open ranges so overlapping cues count once and gaps stay outside the denominator.
    size = T.window_seconds
    ranges = sorted(
        (int(s.start // size), math.ceil(s.end / size))
        for s in sources.transcript
        if s.text.strip() and s.end > s.start
    )
    windows = {sec // size for sec in times}
    total = covered = previous_end = 0
    for start, end in ranges:
        start = max(start, previous_end)
        if end > start:
            total += end - start
            covered += sum(start <= window < end for window in windows)
            previous_end = end
    return covered / total if total else None


def _tokens(text: str, *, han: bool) -> set[str]:
    tokens = set(re.findall(r"\d+(?:\.\d+)?", text))
    tokens.update(w for w in re.findall(r"[a-z]+", text.lower()) if len(w) >= T.min_word_chars and w not in _STOP)
    for match in PROTECTED_SPAN.finditer(text):
        if match[0].startswith("$"):
            # Retain short variables and subscripts shared by translated math explanations.
            tokens.update(re.findall(r"[a-zA-Z]+(?:_\{?\w+\}?)?|[α-ωΑ-Ω]+", match[0].lower()))
    if han:
        for run in re.findall(_HAN.pattern + "+", text):
            tokens.update(run[i : i + 2] for i in range(len(run) - 1))
    return tokens


class _PageRanking:
    """Compare each cited block with the same set of weighted slide vectors."""

    def __init__(self, slides: dict[str, str]) -> None:
        self.han = any(_HAN.search(page) for page in slides.values())
        self.pages: dict[str, set[str]] = {}
        frequency: Counter[str] = Counter()
        for key, page in slides.items():
            visible = "\n".join(
                _Content(token).prose for token in _MARKDOWN.parse(page) if token.type in {"inline", "html_block"}
            )
            self.pages[key] = _tokens(visible, han=self.han)
            frequency.update(self.pages[key])

        self.weights = {term: math.log(len(slides) / count) ** 2 for term, count in frequency.items()}
        self.norms = {
            key: math.sqrt(math.fsum(self.weights[t] for t in terms)) or 1.0 for key, terms in self.pages.items()
        }

    def scores(self, text: str) -> dict[str, float]:
        # The context norm is common to every page. Stable sums preserve ties across hash seeds.
        context = _tokens(text, han=self.han)
        return {
            key: math.fsum(self.weights[t] for t in context & terms) / self.norms[key]
            for key, terms in self.pages.items()
        }


def _support(
    ctx: ValidationContext, sources: NoteSources, evidence: list[_BlockEvidence], metrics: Metrics
) -> Iterator[ValidationIssue]:
    ranking = None
    if len(sources.slides) >= T.min_rank_pages:
        ranking = ctx.memo("note_page_ranking", lambda: _PageRanking(sources.slides))
    unsupported: list[tuple[str, Citation, str]] = []
    judged = 0
    total = 0
    for index, block in enumerate(evidence):
        if not block.citations:
            continue
        total += len(block.citations)
        nearby = evidence[max(0, index - 1) : index + 2]
        required = T.min_letters_per_citation * sum(len(b.citations) for b in nearby)
        if sum(b.letters for b in nearby) < required and not any(b.has_nonprose for b in nearby):
            judged += len(block.citations)
            unsupported.extend(
                (block.block_id, citation, "No explanation near the citation") for _, citation in block.citations
            )
            continue
        if ranking is None:
            continue
        scores = ranking.scores("\n".join(b.text for b in nearby))
        if not any(scores.values()):
            continue
        judged += len(block.citations)
        for key, citation in block.citations:
            better = sum(score > scores[key] for score in scores.values())
            if better >= T.weak_rank_fraction * (len(scores) - 1):
                unsupported.append((block.block_id, citation, "Weak support in nearby text"))

    count = len(unsupported)
    metrics.update(
        judged_citations=judged,
        unsupported_citations=count,
        citation_support=(judged - count) / judged if judged else None,
    )
    reject = count >= T.min_unsupported and count >= T.unsupported_reject * total
    for block_id, citation, reason in unsupported:
        yield ValidationIssue(
            code="unsupported_citations",
            severity="error" if reject else "warning",
            location=f"block {block_id}",
            source=citation.source,
            message=f"{reason} for slide {citation.key}.",
            example=f"[Explain the key result using the slide's terms or formula.] *slides-[{citation.key}]",
        )


@validator("note.final")
def validate_note(candidate: Candidate) -> ValidationReport:
    ctx = candidate.context
    sources, extracted = note_sources(ctx)
    references, available = _references(ctx, sources, extracted, candidate.content)
    try:
        checked = check_markdown(candidate.content, references)
    except AgentBridgeError as exc:
        raise ValidationUnavailable(str(exc)) from exc
    issues = list(_render_issues(checked, sources, references, available=available, unreadable_text=extracted is None))
    metrics: Metrics = {
        "slide_pages": 0,
        "cited_pages": 0,
        "skipped_pages": 0,
        "page_coverage": None,
        "transcript_coverage": None,
        "judged_citations": 0,
        "unsupported_citations": 0,
        "citation_support": None,
    }
    times: set[int] = set()
    evidence: list[_BlockEvidence] = []
    markdown: list[str] = []
    for block in checked.blocks:
        info = _BlockEvidence(block["id"])
        evidence.append(info)
        text = block["text"]
        parts = []
        start = 0
        for citation in iter_citations(text):
            # Strip page numbers from evidence, retaining image syntax for the file checks.
            parts.append(text[start : citation.start])
            parts.append(
                citation.source if citation.source.startswith("![") else " " + "\n" * citation.source.count("\n")
            )
            start = citation.end
            if citation.seconds is not None:
                times.add(citation.seconds)
            elif citation.kind == "slide":
                key = canonical_slide_key(citation.key, sources.aliases)
                if key in sources.slides:
                    info.citations.append((key, citation))
        parts.append(text[start:])
        markdown.append("".join(parts) + block["gap"])

    _check_body(ctx, markdown, evidence, issues)
    if sources.slides:
        cited = {key for item in evidence for key, _ in item.citations}
        issues.extend(_page_coverage(ctx, sources, cited, metrics))
        if cited:
            issues.extend(_support(ctx, sources, evidence, metrics))
    coverage = _transcript_coverage(sources, times)
    metrics["transcript_coverage"] = coverage
    if coverage is not None and coverage < T.transcript_warn:
        issues.append(
            ValidationIssue(
                code="low_transcript_coverage",
                severity="warning",
                message=f"Time citations cover {coverage:.0%} of the transcript windows.",
            )
        )
    return report_of(issues, metrics)
