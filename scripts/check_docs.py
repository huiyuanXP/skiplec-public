#!/usr/bin/env python3
"""Check Markdown links, anchors, index, file names and language pairs.

1. Every relative Markdown link resolves to an existing path, and its `#fragment` matches a heading of the
   target Markdown file. An unpaired document may target either language version of a paired document.
2. Every module README.md and README.zh-CN.md names real repo files in its backticked source file names: the
   token equals or ends a tracked path (`celery_tasks.py`, `document_parsing/celery_tasks.py`,
   `/app/backend/scripts/entrypoint.sh`).
3. Every module, counting both language versions as one, is linked from docs/README.md or docs/README.zh-CN.md.
4. Every line of docs/features.md is at most 200 characters: short lines let parallel task edits merge automatically.
5. Public Markdown is every Markdown file that scripts/public/export.py keeps, minus the SINGLE_LANGUAGE patterns;
   without export.py every Markdown file is public. Each public document is X.md (English) or X.zh-CN.md (Chinese,
   in the same directory). Both versions exist, start with an H1 title and show a switch line right after it:
   `English · [简体中文](X.zh-CN.md)` and `[English](X.md) · 简体中文`.
6. Paired versions compare their public content: heading levels match; code blocks match in count, fence language,
   line count and lines (with Chinese present, only the text before the first comment marker counts, `--` being a
   comment only inside sql fences); tables match in count, row count and column count; list item counts match;
   inline code sets match, allowing a version as many extra tokens as the other version has Chinese inline code
   tokens; link targets match by repository path, with anchors into paired documents compared by heading ordinal;
   links to a paired document use the source file's language. Content marked `<!-- internal -->` is not public,
   so it only has to appear in one version.
7. DOCS_LANGUAGE_MISMATCH=warn reports language findings as GitHub warnings, and reports a link, anchor or file-name
   finding as a warning when only one version of a complete pair has it. Unpaired documents, features lines and
   index findings stay errors. A document's link to its own missing version counts as the missing version.
"""

from __future__ import annotations

import importlib.util
import os
import posixpath
import re
import subprocess
import sys
from collections import Counter, defaultdict
from functools import cache
from itertools import groupby, zip_longest
from pathlib import Path, PurePosixPath
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
INDEX = "docs/README.md"
FEATURES = "docs/features.md"
FEATURES_MAX_LINE = 200
MODULE_ROOTS = ("backend/", "frontend/", "deploy/", "scripts/", "e2e/", "infra/")
ZH_SUFFIX = ".zh-CN.md"
WARN_ENV = "DOCS_LANGUAGE_MISMATCH"
FIXTURE_SAMPLE = r"(?:^|/)fixtures/(?:.*/)?(?!README(?:\.zh-CN)?\.md$)[^/]*\.md$"
SINGLE_LANGUAGE = (
    r"(?:^|/)THIRD_PARTY_NOTICES\.md$",  # License notices are reproduced verbatim.
    r"(?:^|/)SOURCE\.md$",  # Upstream source records are kept as written.
    FIXTURE_SAMPLE,  # Test inputs under fixtures are data, so only their READMEs are paired.
    r"^\.github/pull_request_template\.md$",  # The template states both languages in one file.
)
LINK_RE = re.compile(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
FENCE_RE = re.compile(r"^\s*(```|~~~)")
FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})(.*?\S)?\s*$")
INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
FILE_TOKEN_RE = re.compile(r"^[\w.@/-]+\.(?:py|pyi|ts|tsx|js|mjs|cjs|sh|yml|yaml|toml|sql|css)$")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
H1_RE, TABLE_RE, LIST_RE = re.compile(r"^# "), re.compile(r"^\s*\|"), re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
SCHEME_RE = re.compile(r"^[a-z][a-z0-9+.-]*:")
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
COMMENT_RE = re.compile(r"(?:^|\s)(?:#|//|<!--)")
SQL_COMMENT_RE = re.compile(r"(?:^|\s)(?:#|//|<!--|--)")


class Finding(NamedTuple):
    path: str
    line: int
    message: str


class Heading(NamedTuple):
    level: int
    line: int
    index: int
    slug: str


class CodeBlock:
    __slots__ = ("language", "lines", "start")

    def __init__(self, start: int, language: str):
        self.start, self.language, self.lines = start, language, []


class Side(NamedTuple):
    path: str
    lines: list[tuple[int, str]]
    headings: list[Heading]
    switch: int


class Section(NamedTuple):
    path: str
    heading: Heading
    lines: list[tuple[int, str]]


def pair_key(path: str) -> str:
    return path[: -len(ZH_SUFFIX)] + ".md" if path.endswith(ZH_SUFFIX) else path


def relative_path(base, target: str) -> str | None:
    path = posixpath.normpath(posixpath.join(str(base), target))
    return None if path == ".." or path.startswith(("../", "/")) else path


class Repository:
    """Files and parsed lines of one repository checkout, each read once."""

    def __init__(self, root: Path):
        output = subprocess.run(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
            cwd=root, check=True, capture_output=True, text=True,
        ).stdout
        self.root = root
        self.files = [path for path in output.splitlines() if path and (root / path).exists()]
        self.file_set = set(self.files)
        self.directories = {str(parent) for path in self.files for parent in PurePosixPath(path).parents}
        export_path = root / "scripts/public/export.py"
        self.exporter = None
        if export_path.is_file():
            spec = importlib.util.spec_from_file_location("check_docs_export", export_path)
            self.exporter = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.exporter)
        self.excluded = self.exporter.exclusions(self.files) if self.exporter else set()
        self.removed = self.exporter.removed_paths(self.files, self.excluded) if self.exporter else set()
        self.markdown = [path for path in self.files if path.endswith(".md") and "node_modules/" not in path
                         and not re.search(FIXTURE_SAMPLE, path)]
        self.public_markdown = [path for path in self.markdown if path not in self.excluded
                                and not any(re.search(pattern, path) for pattern in SINGLE_LANGUAGE)]
        self.pairs: dict[str, dict[str, str]] = {}
        for path in self.public_markdown:
            self.pairs.setdefault(pair_key(path), {})["zh" if path.endswith(ZH_SUFFIX) else "en"] = path
        self.complete_pairs = {key: langs for key, langs in self.pairs.items() if len(langs) == 2}
        self.paired_files = {path for langs in self.complete_pairs.values() for path in langs.values()}
        self.raw_bytes, self.lines, self.public_lines, self.headings = [
            cache(method) for method in (self.raw_bytes, self.lines, self.public_lines, self.headings)]

    def exists(self, path: str) -> bool:
        return path in self.file_set or path in self.directories or path == "."

    def raw_bytes(self, doc: str) -> bytes:
        return (self.root / doc).read_bytes()

    def lines(self, doc: str) -> list[tuple[int, str]]:
        return list(enumerate(self.raw_bytes(doc).decode("utf-8").splitlines(), 1))

    def public_lines(self, doc: str) -> list[tuple[int, str]]:
        if self.exporter and doc in self.public_markdown:
            exported = self.exporter.public_lines(doc, self.raw_bytes(doc), self.removed)
            return [(number, line.removesuffix("\n").removesuffix("\r")) for number, line in exported]
        return self.lines(doc)

    def headings(self, doc: str, public: bool) -> list[Heading]:
        """Links may target internal sections; comparisons see only the public ones."""
        records, counts = [], {}
        for index, number, line in prose_indexed(self.public_lines(doc) if public else self.lines(doc)):
            match = HEADING_RE.match(line)
            if not match:
                continue
            title = INLINE_CODE_RE.sub(lambda pair: pair.group(1), match.group(2))
            slug = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
            seen = counts.get(slug, 0)
            counts[slug] = seen + 1
            records.append(Heading(len(match.group(1)), number, index, slug if seen == 0 else f"{slug}-{seen}"))
        return records


def prose_indexed(lines: list[tuple[int, str]]):
    in_fence = False
    for index, (number, line) in enumerate(lines):
        if FENCE_RE.match(line):
            in_fence = not in_fence
        elif not in_fence:
            yield index, number, line


def split_prose(lines: list[tuple[int, str]]):
    return ((number, line) for _, number, line in prose_indexed(lines))


def links_with_lines(lines):
    return [(match.group(1), number) for number, line in lines
            for match in LINK_RE.finditer(INLINE_CODE_RE.sub("", line))]


def check_links_and_anchors(repository: Repository) -> tuple[list[Finding], set[str]]:
    findings, linked_from_index = [], set()
    for doc in repository.markdown:
        base = PurePosixPath(doc).parent
        for target, number in links_with_lines(split_prose(repository.lines(doc))):
            if SCHEME_RE.match(target):
                continue
            path, _, fragment = target.partition("#")
            resolved = relative_path(base, path) if path else doc
            if resolved is None or not repository.exists(resolved):
                # The switch line of a one-language document is covered by its missing version finding.
                if doc not in repository.public_markdown or pair_key(resolved or "") != pair_key(doc):
                    findings.append(Finding(doc, number, f"broken link -> {path}"))
                continue
            if doc in ("docs/README.md", "docs/README.zh-CN.md") and path:
                linked_from_index.add(resolved)
            if fragment and resolved.endswith(".md"):
                names = [resolved]
                if resolved in repository.paired_files and doc not in repository.paired_files:
                    names.append(pair_key(resolved) if resolved.endswith(ZH_SUFFIX) else resolved[:-3] + ZH_SUFFIX)
                slugs = {heading.slug for name in names for heading in repository.headings(name, False)}
                if fragment not in slugs:
                    findings.append(Finding(doc, number, f"missing anchor -> {target}"))
    return findings, linked_from_index


def check_modules(repository: Repository, modules: list[str], linked_from_index: set[str]):
    suffixes = {"/".join(parts[index:]) for path in repository.files
                for parts in [PurePosixPath(path).parts] for index in range(len(parts))}
    file_findings, index_findings, groups = [], [], {}
    for readme in modules:
        if "fixtures" not in PurePosixPath(readme).parts[:-1]:
            groups.setdefault(pair_key(readme), []).append(readme)
        for number, line in split_prose(repository.lines(readme)):
            for raw_token in INLINE_CODE_RE.findall(line):
                token = raw_token.strip()
                if FILE_TOKEN_RE.match(token) and token.lstrip("/") not in suffixes \
                        and token.split("/", 2)[-1] not in suffixes:
                    file_findings.append(Finding(readme, number, f"unknown file name -> {token}"))
    for key, group in sorted(groups.items()):
        if not any(readme in linked_from_index for readme in group):
            target = key if key in repository.file_set else group[0]
            index_findings.append(Finding(INDEX, 1, f"module README not indexed -> {target}"))
    return file_findings, index_findings


def check_title_and_switch(path: str, lines: list[tuple[int, str]], expected: str, findings: list[Finding]) -> int:
    first_content = next((index for index, (_, line) in enumerate(lines) if line.strip()), None)
    if first_content is None or not H1_RE.match(lines[first_content][1]):
        line_number = lines[first_content][0] if first_content is not None else 1
        findings.append(Finding(path, line_number, f"first content line must be an H1 heading -> {path}"))
    h1 = next((index for index, (_, line) in enumerate(lines) if H1_RE.match(line)), None)
    switch = None if h1 is None else next((i for i in range(h1 + 1, len(lines)) if lines[i][1].strip()), None)
    if switch is None:
        line_number = lines[h1][0] if h1 is not None else 1
        findings.append(Finding(path, line_number, f"switch line must be `{expected}` after the H1 -> {path}"))
    elif lines[switch][1].strip() != expected:
        findings.append(Finding(path, lines[switch][0], f"switch line must be `{expected}` -> {path}"))
    return -1 if switch is None else switch


def check_same_language_links(side: Side, repository: Repository, findings: list[Finding]) -> None:
    is_chinese = side.path.endswith(ZH_SUFFIX)
    base = PurePosixPath(side.path).parent
    content = [item for position, item in enumerate(side.lines) if position != side.switch]
    for target, number in links_with_lines(split_prose(content)):
        path = target.partition("#")[0]
        resolved = None if SCHEME_RE.match(target) or not path.endswith(".md") else relative_path(base, path)
        if resolved not in repository.paired_files:
            continue
        if is_chinese != resolved.endswith(ZH_SUFFIX):
            expected = resolved[:-3] + ZH_SUFFIX if is_chinese else pair_key(resolved)
            language = "English" if is_chinese else "Chinese"
            message = f"link to paired document uses {language} path -> {expected}; update {side.path}"
            findings.append(Finding(side.path, number, message))


def code_line_equal(english: str, chinese: str, language: str) -> bool:
    english_chinese, chinese_chinese = bool(CJK_RE.search(english)), bool(CJK_RE.search(chinese))
    if not english_chinese and not chinese_chinese:
        return english.rstrip() == chinese.rstrip()
    comment = SQL_COMMENT_RE if language == "sql" else COMMENT_RE
    english_match, chinese_match = comment.search(english), comment.search(chinese)
    if (english_chinese and not english_match) or (chinese_chinese and not chinese_match):
        return True
    english_part = english[: english_match.start()].rstrip() if english_match else english.rstrip()
    chinese_part = chinese[: chinese_match.start()].rstrip() if chinese_match else chinese.rstrip()
    return english_part == chinese_part


def code_blocks(lines: list[tuple[int, str]]) -> list[CodeBlock]:
    blocks, current = [], None
    for number, line in lines:
        if FENCE_RE.match(line):
            if current:
                current = None
            else:
                match = FENCE_OPEN_RE.match(line)
                current = CodeBlock(number, (match.group(2) or "").strip() if match else "")
                blocks.append(current)
        elif current is not None:
            current.lines.append((number, line))
    return blocks


def tables(lines: list[tuple[int, str]]) -> list[list[tuple[int, str]]]:
    groups = groupby(split_prose(lines), key=lambda pair: bool(TABLE_RE.match(pair[1])))
    return [list(group) for is_table, group in groups if is_table]


def table_columns(line: str) -> int:
    stripped = line.strip()
    cells = re.split(r"(?<!\\)\|", stripped)[int(stripped.startswith("|")):]
    return len(cells) - int(bool(cells) and cells[-1] == "" and stripped.endswith("|") and not stripped.endswith("\\|"))


def section_lines(side: Side, index: int) -> list[tuple[int, str]]:
    start = side.headings[index].index + 1
    end = side.headings[index + 1].index if index + 1 < len(side.headings) else len(side.lines)
    return [item for position, item in enumerate(side.lines[start:end], start) if position != side.switch]


def section_items(section: Section, link_key):
    """{kind: [(value, line), ...]} of the parts both versions share."""
    prose = list(split_prose(section.lines))
    return {
        "code block": [((block.language, len(block.lines)), block.start) for block in code_blocks(section.lines)],
        "table row": [((number, table_columns(line)), line_number)
                      for number, table in enumerate(tables(section.lines), 1) for line_number, line in table],
        "list item": [(None, number) for number, line in prose if LIST_RE.match(line)],
        "inline code": [(match.group(1), number) for number, line in prose for match in INLINE_CODE_RE.finditer(line)],
        "link": [(link_key(raw), number) for raw, number in links_with_lines(prose)],
    }


def diff_finding(kind: str, english: Section, chinese: Section, items) -> Finding:
    english_item, chinese_item = items
    english_line = english_item[1] if english_item else english.heading.line
    chinese_line = chinese_item[1] if chinese_item else chinese.heading.line
    english_text = "none" if english_item is None else ("item" if english_item[0] is None else str(english_item[0]))
    chinese_text = "none" if chinese_item is None else ("item" if chinese_item[0] is None else str(chinese_item[0]))
    message = (f"{kind} differs: {english.path}:{english_line} {english_text},"
               f" {chinese.path}:{chinese_line} {chinese_text}")
    return Finding(chinese.path, chinese_line, message)


def extra_item(items, values):
    values = sorted(values)
    if not values:
        return None
    first_lines = {value: next(number for token, number in items if token == value) for value in set(values)}
    return ", ".join(f"`{value}`" for value in values), min(first_lines.values())


def normalize_link(repository: Repository, source_doc: str, raw_target: str) -> str:
    if SCHEME_RE.match(raw_target):
        return raw_target
    path, _, fragment = raw_target.partition("#")
    target = relative_path(PurePosixPath(source_doc).parent, path) if path else source_doc
    if target is None:
        return raw_target
    normalized = pair_key(target) if target.endswith(ZH_SUFFIX) else target
    if fragment and target in repository.paired_files:
        ordinals = {heading.slug: number for number, heading in enumerate(repository.headings(target, True), 1)}
        if ordinal := ordinals.get(fragment):
            fragment = str(ordinal)
    return f"{normalized}#{fragment}" if fragment else normalized


def compare_section(repository: Repository, english: Section, chinese: Section, findings):
    english_parts = section_items(english, lambda raw: normalize_link(repository, english.path, raw))
    chinese_parts = section_items(chinese, lambda raw: normalize_link(repository, chinese.path, raw))
    code_blocks_match = True
    for kind in ("code block", "table row", "list item"):
        for english_item, chinese_item in zip_longest(english_parts[kind], chinese_parts[kind]):
            if english_item and chinese_item and english_item[0] == chinese_item[0]:
                continue
            findings.append(diff_finding(kind, english, chinese, (english_item, chinese_item)))
            code_blocks_match = code_blocks_match and kind != "code block"
            break
    if code_blocks_match:
        for english_block, chinese_block in zip(code_blocks(english.lines), code_blocks(chinese.lines)):
            for (english_number, english_text), (chinese_number, chinese_text) in zip(
                    english_block.lines, chinese_block.lines):
                if code_line_equal(english_text, chinese_text, english_block.language):
                    continue
                message = (f"code line differs: {english.path}:{english_number} `{english_text.rstrip()}`,"
                           f" {chinese.path}:{chinese_number} `{chinese_text.rstrip()}`")
                findings.append(Finding(chinese.path, chinese_number, message))
    english_code, chinese_code = english_parts["inline code"], chinese_parts["inline code"]
    english_set = {token for token, _ in english_code if not CJK_RE.search(token)}
    chinese_set = {token for token, _ in chinese_code if not CJK_RE.search(token)}
    only_english, only_chinese = english_set - chinese_set, chinese_set - english_set
    english_chinese = sum(1 for token, _ in english_code if CJK_RE.search(token))
    chinese_chinese = sum(1 for token, _ in chinese_code if CJK_RE.search(token))
    if len(only_english) > chinese_chinese or len(only_chinese) > english_chinese:
        items = (extra_item(english_code, only_english), extra_item(chinese_code, only_chinese))
        findings.append(diff_finding("inline code", english, chinese, items))
    english_counts = Counter(target for target, _ in english_parts["link"])
    chinese_counts = Counter(target for target, _ in chinese_parts["link"])
    only_english, only_chinese = english_counts - chinese_counts, chinese_counts - english_counts
    if only_english or only_chinese:
        items = (extra_item(english_parts["link"], only_english.elements()),
                 extra_item(chinese_parts["link"], only_chinese.elements()))
        findings.append(diff_finding("link", english, chinese, items))


def compare_headings(english: Side, chinese: Side, findings: list[Finding]) -> bool:
    for index, (english_heading, chinese_heading) in enumerate(
            zip_longest(english.headings, chinese.headings)):
        english_level = english_heading.level if english_heading else None
        chinese_level = chinese_heading.level if chinese_heading else None
        if english_level == chinese_level:
            continue
        english_line = english_heading.line if english_heading else (english.lines[-1][0] if english.lines else 1)
        chinese_line = chinese_heading.line if chinese_heading else (chinese.lines[-1][0] if chinese.lines else 1)
        english_text = f"{english.path}:{english_line} " + (f"level {english_level}" if english_level else "no heading")
        chinese_text = f"{chinese.path}:{chinese_line} " + (f"level {chinese_level}" if chinese_level else "no heading")
        findings.append(Finding(chinese.path, chinese_line,
                                f"heading levels differ at heading {index + 1}: {english_text}, {chinese_text}"))
        return False
    return True


def check_language_pairs(repository: Repository) -> list[Finding]:
    findings = []
    for key, languages in sorted(repository.pairs.items()):
        if "zh" not in languages:
            findings.append(Finding(key, 1, f"missing Chinese version -> {key[:-3]}{ZH_SUFFIX}"))
        if "en" not in languages:
            findings.append(Finding(key[:-3] + ZH_SUFFIX, 1, f"missing English version -> {key}"))
    for key, languages in sorted(repository.complete_pairs.items()):
        english_path, chinese_path = languages["en"], languages["zh"]
        english_lines, chinese_lines = repository.public_lines(english_path), repository.public_lines(chinese_path)
        stem = PurePosixPath(english_path).name[:-3]
        english_switch = check_title_and_switch(
            english_path, english_lines, f"English · [简体中文]({stem}{ZH_SUFFIX})", findings)
        chinese_switch = check_title_and_switch(
            chinese_path, chinese_lines, f"[English]({stem}.md) · 简体中文", findings)
        english = Side(english_path, english_lines, repository.headings(english_path, True), english_switch)
        chinese = Side(chinese_path, chinese_lines, repository.headings(chinese_path, True), chinese_switch)
        check_same_language_links(english, repository, findings)
        check_same_language_links(chinese, repository, findings)
        if not compare_headings(english, chinese, findings):
            continue
        for index, chinese_heading in enumerate(chinese.headings):
            english_section = Section(english_path, english.headings[index], section_lines(english, index))
            chinese_section = Section(chinese_path, chinese_heading, section_lines(chinese, index))
            compare_section(repository, english_section, chinese_section, findings)
    return findings


def normalize_existing(message: str) -> str:
    return re.sub(r"(missing anchor -> .*)#[^\s#]*$", r"\1", message.replace(ZH_SUFFIX, ".md")).rstrip()


def split_findings(repository: Repository, downgradable: list[Finding], direct: list[Finding],
                   language_findings: list[Finding]) -> tuple[list[Finding], list[Finding]]:
    if os.environ.get(WARN_ENV) != "warn":
        return list(language_findings) + downgradable + direct, []
    warnings, errors = list(language_findings), list(direct)
    grouped: dict[tuple[str, str], set[str]] = defaultdict(set)
    for finding in downgradable:
        grouped[(pair_key(finding.path), normalize_existing(finding.message))].add(finding.path)
    for finding in downgradable:
        key = (pair_key(finding.path), normalize_existing(finding.message))
        (warnings if finding.path in repository.paired_files and len(grouped[key]) == 1 else errors).append(finding)
    return errors, warnings


def report(errors: list[Finding], warnings: list[Finding], docs: int, modules: int) -> int:
    sys.stdout.write("".join(f"{finding.path}:{finding.line}: {finding.message}\n" for finding in errors))
    sys.stdout.write("".join(f"::warning file={finding.path},line={finding.line}::{finding.message}\n"
                             for finding in warnings))
    summary = f"check_docs: {docs} docs, {modules} module READMEs, {len(errors)} errors"
    summary += f", {len(warnings)} language warnings" if warnings else ""
    print(summary)
    return 1 if errors else 0


def main(root: Path = ROOT) -> int:
    repository = Repository(root)
    modules = [path for path in repository.markdown
               if path.startswith(MODULE_ROOTS) and PurePosixPath(path).name in {"README.md", "README.zh-CN.md"}]
    link_findings, linked_from_index = check_links_and_anchors(repository)
    file_findings, direct = check_modules(repository, modules, linked_from_index)
    downgradable = list(link_findings) + file_findings
    if FEATURES in repository.file_set:
        long_lines = [Finding(FEATURES, number, f"line has {len(line)} characters, limit {FEATURES_MAX_LINE}"
                              " -> split it into one fact per line")
                      for number, line in repository.lines(FEATURES) if len(line) > FEATURES_MAX_LINE]
        direct += long_lines
    language_findings = check_language_pairs(repository)
    errors, warnings = split_findings(repository, downgradable, direct, language_findings)
    return report(errors, warnings, len(repository.markdown), len(modules))


if __name__ == "__main__":
    sys.exit(main())
