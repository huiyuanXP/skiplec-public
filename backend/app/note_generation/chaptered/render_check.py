"""Render check and targeted self-repair of note markdown.

KaTeX and markdown structure checks run in the Node render-check CLI
(`agents/runtime/node/markdownRender.ts`); citation checks run here against the
task's `slides_img/all_pages.json` and `frames/all_pages.json`. Only failing
blocks, each with one neighbour block per side as read-only context, go to the
pi agent (`render_check` + `edit_block` tools). Blocks still failing after
`max_rounds` agent rounds, or when the gateway refuses a repair call for a negative
balance, and failing blocks beyond `max_blocks`, take the deterministic fallback.
"""

import json
import os
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from markdown_it import MarkdownIt
from pydantic import BaseModel, Field

from app.kernel.artifact_legacy import record_repair_state
from app.kernel.artifacts import best_effort_record
from app.kernel.pending_outputs import Output, register_outputs, settle_outputs
from app.kernel.recipe_runner import AgentTools, Ask
from app.note_generation.chaptered.models import RenderStats
from app.note_generation.chaptered.source_index import canonical_slide_key, normalize_citation_keys
from app.notes import source_materials_state
from app.shared.agents_bridge import AgentBridgeError, run_render_check
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler

logger = get_logger(__name__)

Issue = dict[str, str]  # {kind, message, source}

MAX_ROUNDS = 2
MAX_BLOCKS = 10
MAX_CITATIONS = 3
# Transcript and frame ends can precede the recording end. Match invalid_frame_share's
# 0.1-minute allowance in backend/benchmark/notes/README.md.
RECORDING_GRACE_SEC = 6

_BLOCKS = MarkdownIt("commonmark").disable("inline")
_SPAN_ATTR = re.compile(r"""\sdata-(hash|page)\s*=\s*["']([^"']*)["']""", re.I)
_PAGE_KEY = re.compile(r"page_\d+")
_CITATION_TOKEN = re.compile(
    r"(?P<protected>(?P<ticks>`+).+?(?P=ticks)|\$\$.+?\$\$|(?<!\\)\$(?:\\.|[^$\n\\])+\$"
    r"|\\\(.+?\\\)|\\\[.+?\\\])"
    r"|\*slides-\[(?P<slide>[^\]\n]+)\]|\*frames-\[(?P<frame>[^\]\n]+)\]"
    r"|\*ref-\[(?P<hash>[\w-]+):page_(?P<page>\d+)\]"
    r"|(?P<span><span\b[^>]*\sdata-citation(?=[\s=>])[^>]*>[^<]*</span>)"
    r"|!\[(?:\\.|[^\[\]\\\n]|\[[^\]\n]*\])*\]\("
    r"(?:frames/frame_(?P<image_time>\d{2,3}_\d{2})\.jpg|slides_img/(?P<global_page>page_\d+)\.png)\)"
    r"|\[(?P<timestamp>(?:\d{2,3}|\d{1,2}:\d{2}):\d{2})\](?!\()",
    re.S | re.I,
)
FRAME_TIME = re.compile(r"(\d{2,3}):([0-5]\d)")
FRAME_KEY = re.compile(r"^frame_(\d{2,3})_([0-5]\d)$")

REPAIR_SYSTEM = """You repair blocks of a lecture note (markdown) so they render in KaTeX and follow the note rules.
Rules:
- Math uses $...$ inline and $$...$$ display; each display formula stays on one line. Never use \\(...\\) or \\[...\\].
- Write KaTeX-supported LaTeX; keep the mathematical meaning of every formula exactly.
- Keep the existing citation format (slide spans, images or raw markers) and at most 3 citations in one spot.
  Remove invalid citations and out-of-range timestamps. Preserve the surrounding prose.
- Change only what the issues require; keep the wording, language and all other content of the block.
Each <block role="fix"> lists its issues. Call edit_block once per fix block with the full corrected block text,
read the returned issues, and edit again until it reports no issues. Blocks with role="context" are read-only.
Reply "done" when every fix block passes."""


@dataclass(frozen=True)
class CheckedNote:
    blocks: list[dict[str, str]]
    issues: dict[str, list[Issue]]


class RepairProgress(BaseModel):
    rounds: int = Field(ge=1, le=MAX_ROUNDS)
    edits: dict[str, str]


class UnknownBlock(LookupError):
    """A requested block id is absent from the checked version."""


@dataclass(frozen=True)
class Citation:
    kind: Literal["slide", "frame", "timestamp"]
    key: str
    seconds: int | None
    start: int
    end: int
    source: str


@dataclass(frozen=True)
class CitationSources:
    slide_keys: frozenset[str]
    frame_secs: frozenset[int]
    duration_sec: float | None = None
    slide_aliases: Mapping[str, str] = field(default_factory=dict)


def _frame_seconds(minutes: str, seconds: str) -> int:
    return int(minutes) * 60 + int(seconds)


def citation_sources(
    slides_keys: Iterable[str], frame_keys: Iterable[str], duration_sec: float | None, aliases: Mapping[str, str]
) -> CitationSources:
    frames = (FRAME_KEY.match(key) for key in frame_keys)
    return CitationSources(
        slide_keys=frozenset(slides_keys),
        frame_secs=frozenset(_frame_seconds(*match.groups()) for match in frames if match),
        duration_sec=duration_sec,
        slide_aliases=aliases,
    )


def load_legacy_pages(task_folder: str, subdir: str) -> dict | None:
    content = UniversalFileHandler.read_current_file(os.path.join(task_folder, subdir, "all_pages.json"))
    if not content:
        return None
    try:
        payload = json.loads(content)
    except json.JSONDecodeError:
        logger.warning("render_check_bad_all_pages", extra={"task_folder": task_folder, "subdir": subdir})
        return None
    return payload if isinstance(payload, dict) else None


def load_citation_sources(task_folder: str, duration_sec: float | None = None) -> CitationSources:
    """Slide keys and frame times the note may cite, from the task's all_pages.json files."""
    return citation_sources(
        load_legacy_pages(task_folder, "slides_img") or {},
        load_legacy_pages(task_folder, "frames") or {},
        duration_sec,
        source_materials_state.pdf_hash_aliases(task_folder),
    )


def _mask_code_blocks(text: str) -> str:
    """Keep character offsets stable across fenced and indented Markdown code."""
    if not re.search(r"`{3}|~{3}|^ {4}|^\t", text, re.M):
        return text
    lines = text.splitlines(keepends=True)
    for token in _BLOCKS.parse(text):
        if token.type in {"fence", "code_block"} and token.map:
            for index in range(*token.map):
                lines[index] = " " * len(lines[index])
    return "".join(lines)


def iter_citations(text: str) -> Iterator[Citation]:
    """Yield prose citations in source order. Time keys use colons, slide keys use page numbers."""
    for match in _CITATION_TOKEN.finditer(_mask_code_blocks(text)):
        if match["protected"]:
            continue
        source = text[match.start() : match.end()]
        if key := match["timestamp"]:
            seconds = 0
            for part in key.split(":"):
                seconds = seconds * 60 + int(part)
            yield Citation("timestamp", key, seconds, *match.span(), source)
        elif match["frame"] or match["image_time"]:
            key = match["frame"] or match["image_time"].replace("_", ":")
            clock = FRAME_TIME.fullmatch(key)
            frame_sec = _frame_seconds(*clock.groups()) if clock else None
            yield Citation("frame", key, frame_sec, *match.span(), source)
        else:
            if match["span"]:
                attrs = {name.lower(): value for name, value in _SPAN_ATTR.findall(source)}
                if not attrs.get("hash") or not attrs.get("page", "").isdecimal():
                    continue
                key = f"{attrs['hash']}_{attrs['page'].lstrip('0').zfill(3)}"
            elif match["hash"]:
                key = f"{match['hash']}_{match['page'].lstrip('0').zfill(3)}"
            else:
                key = match["slide"] or match["global_page"]
            yield Citation("slide", key.lower(), None, *match.span(), source)


def check_citations(text: str, sources: CitationSources) -> list[Issue]:
    """Check page and frame existence, recording bounds and consecutive source references."""
    issues: list[Issue] = []
    runs: list[tuple[int, int]] = []
    run_length = run_start = end = 0
    duration = sources.duration_sec
    for citation in iter_citations(text):
        key, seconds, source = citation.key, citation.seconds, citation.source
        beyond = seconds is not None and duration is not None and seconds > duration + RECORDING_GRACE_SEC
        if citation.kind == "timestamp":
            if beyond:
                issues.append(
                    {
                        "kind": "invalid_timestamp",
                        "message": f"Timestamp {key} exceeds the recording duration of {duration} seconds",
                        "source": source,
                    }
                )
            continue

        if not run_length or text[end : citation.start].strip():
            run_length, run_start = 0, citation.start
        run_length += 1
        end = citation.end
        if run_length == MAX_CITATIONS + 1:
            runs.append((run_start, end))
        elif run_length > MAX_CITATIONS:
            runs[-1] = (run_start, end)

        if citation.kind == "slide":
            if _PAGE_KEY.fullmatch(key) and not any(_PAGE_KEY.fullmatch(k) for k in sources.slide_keys):
                continue
            if canonical_slide_key(key, sources.slide_aliases) not in sources.slide_keys:
                issues.append({"kind": "invalid_slide", "message": f"Slide {key} does not exist", "source": source})
        elif seconds is None or seconds not in sources.frame_secs or beyond:
            issues.append({"kind": "invalid_frame", "message": f"Frame {key} does not exist", "source": source})
    for start, stop in runs:
        issues.append(
            {
                "kind": "too_many_citations",
                "message": f"More than {MAX_CITATIONS} citations in one spot",
                "source": text[start:stop],
            }
        )
    return issues


def _block_issues(
    blocks: list[dict[str, str]],
    sources: CitationSources | None,
    *,
    timeout_for: Callable[[float], float] | None = None,
) -> dict[str, list[Issue]]:
    found: dict[str, list[Issue]] = {block["id"]: [] for block in blocks}
    rendered = _run_check(
        {"blocks": [{"id": block["id"], "text": block["text"]} for block in blocks]},
        timeout_for=timeout_for,
    )
    for issue in rendered["issues"]:
        found[issue.pop("block_id")].append(issue)
    if sources:
        for block in blocks:
            found[block["id"]].extend(check_citations(block["text"], sources))
    return found


def check_markdown(
    markdown: str,
    sources: CitationSources | None,
    *,
    timeout_for: Callable[[float], float] | None = None,
) -> CheckedNote:
    """Split a note into stable blocks and check each one in isolation, as the repair agent does."""
    blocks = _run_check({"markdown": markdown}, timeout_for=timeout_for)["blocks"]
    return CheckedNote(blocks, _block_issues(blocks, sources, timeout_for=timeout_for))


def repair_without_model(markdown: str, task_folder: str, *, duration_sec: float | None = None) -> str:
    """Apply deterministic fallbacks to every failing block of a single-writer note."""
    try:
        sources = load_citation_sources(task_folder, duration_sec)
        repaired, _stats = repair_with_ask(
            markdown,
            sources,
            round_fn=lambda _blocks, _pending, _issues: False,
            max_rounds=0,
            max_blocks=0,
        )
    except (AgentBridgeError, StorageReadError, UnicodeDecodeError) as error:
        # The writer has already billed this result, so preserve it when checking is unavailable.
        logger.warning("render_check_unavailable", extra={"task_folder": task_folder, "error": str(error)})
        return markdown
    return repaired


def persist_repair_state(task_folder: str, key: str, markdown: str, stats: RenderStats) -> None:
    """Keep round snapshots for tracing and retain the final result for downstream readers."""

    def persist() -> bool:
        repair_dir = os.path.join(task_folder, "note_parts", "repair")
        os.makedirs(repair_dir, exist_ok=True)
        UniversalFileHandler.write_file(os.path.join(repair_dir, f"{key}.md"), markdown)
        if key != "final":
            record_repair_state(task_folder, key, markdown, validation_report=stats.model_dump())
        return True

    if not best_effort_record("note.repair", persist, task_folder=task_folder, key=key) or key != "final":
        return
    best_effort_record("note.chapter", lambda: settle_outputs(task_folder, "note.chapter"), task_folder=task_folder)
    register_outputs(
        task_folder,
        Output(
            "note.repair",
            key,
            markdown,
            media_type="text/markdown; charset=utf-8",
            producer="recipe:notegen",
            inputs=(("note.chapter", "*"), ("note.outline", "outline")),
            validation_report=stats.model_dump(),
        ),
    )


def repair_with_ask(
    markdown: str,
    citation_sources: CitationSources | None,
    *,
    round_fn: Callable[[list[dict[str, str]], list[str], dict[str, list[Issue]]], bool],
    max_rounds: int = MAX_ROUNDS,
    max_blocks: int = MAX_BLOCKS,
    block_ids: Sequence[str] | None = None,
    fallback: bool = True,
    progress: RepairProgress | None = None,
    on_round: Callable[[str, RenderStats, dict[str, str]], None] | None = None,
    timeout_for: Callable[[float], float] | None = None,
    model: str = "",
) -> tuple[str, RenderStats]:
    """Ask-driven render repair loop shared by the recipe and single-step repair."""
    aliases = citation_sources.slide_aliases if citation_sources is not None else {}
    checked = check_markdown(markdown, citation_sources, timeout_for=timeout_for)
    blocks, issues = checked.blocks, checked.issues
    by_id = {block["id"]: block for block in blocks}
    stats = RenderStats(issues_before=sum(map(len, issues.values())))

    failing = [key for key, errors in issues.items() if errors]
    if block_ids is not None:
        selected = set(block_ids)
        if unknown := selected - by_id.keys():
            raise UnknownBlock(", ".join(sorted(unknown)))
        failing = [key for key in failing if key in selected]
    selected_ids = failing[:max_blocks]
    originals = {key: by_id[key]["text"] for key in selected_ids} if not fallback else {}
    # Edits can split paragraphs. Keep the original block boundaries until the final check.
    if progress and progress.edits.keys() <= set(selected_ids):
        restored = [{"id": key, "text": text} for key, text in progress.edits.items()]
        checked_edits = _block_issues(restored, citation_sources, timeout_for=timeout_for) if restored else {}
        if not any(checked_edits.values()):
            for key, text in progress.edits.items():
                by_id[key]["text"] = text
            issues.update(checked_edits)
            stats.repair_rounds = progress.rounds
    pending = [key for key in selected_ids if issues[key]]
    for _ in range(stats.repair_rounds, max_rounds):
        if not pending:
            break
        if round_fn(blocks, pending, issues):
            # The note keeps what was already paid for; the fallbacks below cover the failing blocks.
            break
        stats.repair_rounds += 1
        for block_id in pending:
            by_id[block_id]["text"] = normalize_citation_keys(by_id[block_id]["text"], aliases)
        issues.update(
            _block_issues(
                [by_id[block_id] for block_id in pending], citation_sources, timeout_for=timeout_for
            )
        )
        pending = [block_id for block_id in pending if issues[block_id]]
        if on_round is not None:
            edits = {key: by_id[key]["text"] for key in selected_ids if not issues[key]}
            on_round("".join(block["text"] + block["gap"] for block in blocks), stats, edits)
    stats.repaired_blocks = len(selected_ids) - len(pending)

    if fallback:
        leftover = pending + failing[max_blocks:]
        for block_id in leftover:
            text = fallback_block(by_id[block_id]["text"], issues[block_id])
            by_id[block_id]["text"] = normalize_citation_keys(text, aliases)
        stats.fallback_blocks = len(leftover)
    else:
        stats.repaired_ids = [key for key in selected_ids if not issues[key]]
        stats.remaining_ids = pending + failing[max_blocks:]
        for block_id in pending:
            by_id[block_id]["text"] = originals[block_id]

    repaired = "".join(block["text"] + block["gap"] for block in blocks)
    final = _run_check({"markdown": repaired}, timeout_for=timeout_for)
    stats.issues_after = len(final["issues"])
    if citation_sources:
        stats.issues_after += sum(len(check_citations(block["text"], citation_sources)) for block in final["blocks"])
    logger.info("render_repair_done", extra={"model": model, **stats.model_dump()})
    return repaired, stats


def _run_check(
    payload: dict[str, Any],
    *,
    timeout_for: Callable[[float], float] | None = None,
) -> dict[str, Any]:
    if timeout_for is not None:
        try:
            return run_render_check(payload, timeout=timeout_for(120.0))
        except AgentBridgeError as error:
            timeout_for(0.0)  # raises the run deadline error when the run is already past its deadline
            raise error
    return run_render_check(payload, timeout=120.0)


def _context_blocks(
    blocks: list[dict[str, str]], pending: list[str]
) -> tuple[list[dict[str, str]], dict[str, int]]:
    index = {block["id"]: position for position, block in enumerate(blocks)}
    wanted = sorted(
        {near for block_id in pending for near in range(index[block_id] - 1, index[block_id] + 2)}
        & set(range(len(blocks)))
    )
    return [{"id": blocks[i]["id"], "text": blocks[i]["text"]} for i in wanted], index


def ask_round(
    ask: Ask,
    blocks: list[dict[str, str]],
    pending: list[str],
    issues: dict[str, list[Issue]],
) -> None:
    """One tool-using ask over the pending blocks; edits land in ``blocks`` in place."""
    context_blocks, index = _context_blocks(blocks, pending)
    messages = [
        {"role": "system", "content": REPAIR_SYSTEM},
        {"role": "user", "content": _repair_request(context_blocks, pending, issues)},
    ]

    def context(_attempt: int) -> dict[str, Any]:
        return {"document": {"blocks": context_blocks, "editable": pending}}

    def read(_attempt: int, output: dict[str, Any], error: AgentBridgeError | None) -> bool:
        if error is not None:
            raise error
        edited = {block["id"]: block["text"] for block in output["tool_context"]["document"]["blocks"]}
        for block_id in pending:
            blocks[index[block_id]]["text"] = edited[block_id]
        return True

    ask(
        messages,
        lambda reply: reply,
        tools=AgentTools(
            names=("render_check", "edit_block"),
            context=context,
            read=read,
            max_turns=min(4 + 2 * len(pending), 30),
            timeout=600.0,
        ),
    )


def _repair_request(context_blocks: list[dict[str, str]], pending: list[str], issues: dict[str, list[Issue]]) -> str:
    parts = []
    for block in context_blocks:
        if block["id"] in pending:
            listed = "\n".join(
                f"- {issue['kind']}: {issue['message']} (in: {issue['source']})" for issue in issues[block["id"]]
            )
            parts.append(
                f'<block id="{block["id"]}" role="fix">\n{block["text"]}\n</block>\nIssues of {block["id"]}:\n{listed}'
            )
        else:
            parts.append(f'<block id="{block["id"]}" role="context">\n{block["text"]}\n</block>')
    return "\n\n".join(parts)


def _unwrap_math(source: str) -> str:
    return source.strip("$").strip()


# Math and code spans keep their backslash sequences; `\\[2pt]` inside `aligned` is a row break.
PROTECTED_SPAN = re.compile(r"(`[^`\n]+`|\$\$.+?\$\$|\$(?:\\.|[^$\n\\])+?\$)", re.S)


def _convert_delimiters(text: str) -> str:
    """`\\(...\\)` -> `$...$` and `\\[...\\]` -> `$$...$$` in prose, as the note renderer reads them."""
    parts = PROTECTED_SPAN.split(text)
    for index in range(0, len(parts), 2):
        parts[index] = re.sub(r"(?<!\\)\\[()]", "$", re.sub(r"(?<!\\)\\[\[\]]", "$$", parts[index]))
    return "".join(parts)


def _fence_marker(source: str) -> str:
    """The backtick or tilde run that opened an unclosed fence (``` when the block lost it)."""
    match = re.match(r" *([`~]+)", source)
    return match.group(1) if match else "```"


def _replace_citation(text: str, source: str, replacement: str = "") -> str:
    """A code example may contain the exact same marker as the prose being repaired."""
    for citation in iter_citations(text):
        if text.startswith(source, citation.start):
            return text[: citation.start] + replacement + text[citation.start + len(source) :]
    return text


def _trim_run(text: str, source: str) -> str:
    for index, citation in enumerate(iter_citations(source), 1):
        if index == MAX_CITATIONS:
            return _replace_citation(text, source, source[: citation.end])
    return text


FALLBACKS: dict[str, Callable[[str, str], str]] = {
    "katex": lambda text, source: text.replace(source, f"`{' '.join(_unwrap_math(source).split())}`", 1),
    "multiline_display_math": lambda text, source: text.replace(source, " ".join(source.split()), 1),
    "unclosed_fence": lambda text, source: f"{text}\n{_fence_marker(source)}",
    "leftover_delimiter": lambda text, _source: _convert_delimiters(text),
    "invalid_slide": _replace_citation,
    "invalid_frame": _replace_citation,
    "too_many_citations": _trim_run,
}


def fallback_block(text: str, issues: list[Issue]) -> str:
    """Formula -> inline code, invalid citation -> dropped, citation run -> first 3; other kinds stay as they are."""
    # Trim whole runs while their original text still includes each invalid marker.
    for issue in sorted(issues, key=lambda issue: issue["kind"] != "too_many_citations"):
        fallback = FALLBACKS.get(issue["kind"])
        if fallback:
            text = fallback(text, issue["source"])
    return text
