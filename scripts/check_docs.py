#!/usr/bin/env python3
"""Check the Markdown knowledge base: relative links, index coverage, file names.

1. Every relative Markdown link resolves to an existing path, and its
   `#fragment` matches a heading of the target Markdown file.
2. Every module README.md is linked from docs/README.md.
3. Every backticked source file name in a module README.md names a repo file:
   the token equals or ends a tracked path (`celery_tasks.py`,
   `document_parsing/celery_tasks.py`, `/app/backend/scripts/entrypoint.sh`).
4. Every line of docs/features.md is at most 200 characters: short lines let
   parallel task edits merge automatically.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
INDEX = "docs/README.md"
FEATURES = "docs/features.md"
FEATURES_MAX_LINE = 200
MODULE_ROOTS = ("backend/", "frontend/", "deploy/", "scripts/", "e2e/", "infra/")
SKIP_PREFIXES = ("backend/tests/fixtures/",)

LINK_RE = re.compile(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
FENCE_RE = re.compile(r"^\s*(```|~~~)")
INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
FILE_TOKEN_RE = re.compile(
    r"^[\w.@/-]+\.(?:py|pyi|ts|tsx|js|mjs|cjs|sh|yml|yaml|toml|sql|css)$"
)


def repo_files(root: Path) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=root, check=True, capture_output=True, text=True,
    ).stdout
    return [line for line in out.splitlines() if line and (root / line).exists()]


def prose_lines(text: str):
    in_fence = False
    for number, line in enumerate(text.splitlines(), start=1):
        if FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if not in_fence:
            yield number, line


def link_targets(line: str):
    stripped = INLINE_CODE_RE.sub("", line)
    for match in LINK_RE.finditer(stripped):
        target = match.group(1)
        if re.match(r"^[a-z][a-z0-9+.-]*:", target):
            continue
        path, _, fragment = target.partition("#")
        yield path, fragment


def heading_slugs(text: str) -> set[str]:
    """GitHub-style heading anchors, with -1/-2 suffixes for repeats."""
    slugs: set[str] = set()
    counts: dict[str, int] = {}
    for _, line in prose_lines(text):
        match = re.match(r"^#{1,6}\s+(.*?)\s*#*\s*$", line)
        if not match:
            continue
        title = INLINE_CODE_RE.sub(lambda m: m.group(1), match.group(1))
        slug = re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")
        seen = counts.get(slug, 0)
        counts[slug] = seen + 1
        slugs.add(slug if seen == 0 else f"{slug}-{seen}")
    return slugs


def is_module_readme(path: str) -> bool:
    return (
        path.endswith("/README.md")
        and path.startswith(MODULE_ROOTS)
        and not path.startswith(SKIP_PREFIXES)
    )


def main(root: Path = ROOT) -> int:
    files = repo_files(root)
    file_set = set(files)
    dir_set = {str(PurePosixPath(f).parent) for f in files}
    for d in list(dir_set):
        parts = PurePosixPath(d).parts
        dir_set.update(str(PurePosixPath(*parts[:i])) for i in range(1, len(parts)))
    markdown = [
        f for f in files
        if f.endswith(".md") and "node_modules/" not in f and not f.startswith(SKIP_PREFIXES)
    ]
    errors: list[str] = []

    def exists(rel: PurePosixPath) -> bool:
        key = str(rel)
        return key in file_set or key in dir_set or key == "."

    def normalize(base: PurePosixPath, target: str) -> PurePosixPath | None:
        parts: list[str] = []
        for part in (base / target).parts:
            if part == "..":
                if not parts:
                    return None
                parts.pop()
            elif part != ".":
                parts.append(part)
        return PurePosixPath(*parts) if parts else PurePosixPath(".")

    slug_cache: dict[str, set[str]] = {}

    def anchors(doc: str) -> set[str]:
        if doc not in slug_cache:
            slug_cache[doc] = heading_slugs((root / doc).read_text(encoding="utf-8"))
        return slug_cache[doc]

    linked_from_index: set[str] = set()
    for doc in markdown:
        base = PurePosixPath(doc).parent
        text = (root / doc).read_text(encoding="utf-8")
        for number, line in prose_lines(text):
            for target, fragment in link_targets(line):
                resolved = normalize(base, target) if target else PurePosixPath(doc)
                if resolved is None or not exists(resolved):
                    errors.append(f"{doc}:{number}: broken link -> {target}")
                    continue
                if doc == INDEX and target:
                    linked_from_index.add(str(resolved))
                if fragment and str(resolved).endswith(".md") and fragment not in anchors(str(resolved)):
                    errors.append(f"{doc}:{number}: missing anchor -> {target}#{fragment}")

    modules = [f for f in markdown if is_module_readme(f)]
    for readme in modules:
        if readme not in linked_from_index:
            errors.append(f"{INDEX}: module README not indexed -> {readme}")

    suffixes: set[str] = set()
    for f in files:
        parts = PurePosixPath(f).parts
        suffixes.update("/".join(parts[i:]) for i in range(len(parts)))
    for readme in modules:
        text = (root / readme).read_text(encoding="utf-8")
        for number, line in prose_lines(text):
            for token in INLINE_CODE_RE.findall(line):
                token = token.strip()
                if not FILE_TOKEN_RE.match(token):
                    continue
                if token.lstrip("/") in suffixes or token.split("/", 2)[-1] in suffixes:
                    continue
                errors.append(f"{readme}:{number}: unknown file name -> {token}")

    if FEATURES in file_set:
        text = (root / FEATURES).read_text(encoding="utf-8")
        for number, line in enumerate(text.splitlines(), start=1):
            if len(line) > FEATURES_MAX_LINE:
                errors.append(
                    f"{FEATURES}:{number}: line has {len(line)} characters, "
                    f"limit {FEATURES_MAX_LINE} -> split it into one fact per line"
                )

    for error in errors:
        print(error)
    print(f"check_docs: {len(markdown)} docs, {len(modules)} module READMEs, {len(errors)} errors")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
