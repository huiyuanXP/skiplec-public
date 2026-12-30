#!/usr/bin/env python3
"""Check deploy/Dockerfile.frontend.dockerignore covers every frontend build input.

Required roots come from:
- Vite config and plugin path resolution, publicDir, and local imports
- tsconfig.json compilerOptions.paths and include
- tsconfig.node.json include root files
- import.meta.glob patterns in frontend source
- package.json workspaces
"""

from __future__ import annotations

import json
import posixpath
import re
import sys
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
DOCKERIGNORE = "deploy/Dockerfile.frontend.dockerignore"
VITE_CONFIG_FILES = ("vite.config.ts", "vite.chunks.ts", "vite.offline.ts")
# TypeScript project include roots that are maintenance tooling, not Vite inputs.
NON_BUILD_INCLUDE_ROOTS = {"scripts"}

VITE_RESOLVE_RE = re.compile(
    r"path\.(?:resolve|join)\(\s*(?:__dirname|root)\s*,\s*(['\"])([^'\"]+)\1"
)
VITE_PUBLIC_DIR_RE = re.compile(r"\bpublicDir\s*:\s*(['\"])([^'\"]+)\1")
LOCAL_IMPORT_RE = re.compile(r"\bfrom\s*(['\"])\./([^'\"]+)\1")
GLOB_RE = re.compile(r"import\.meta\.glob\(\s*(['\"])([^'\"]+)\1")
SOURCE_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs"}
SKIPPED_DIRS = {"node_modules", "coverage", "dist"}
FILE_SUFFIXES = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", ".cjs")


def strip_jsonc(text: str) -> str:
    out: list[str] = []
    index = 0
    length = len(text)
    in_string = False
    escaped = False
    while index < length:
        char = text[index]
        following = text[index + 1] if index + 1 < length else ""
        if in_string:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
            out.append(char)
            index += 1
            continue
        if char == "/" and following == "/":
            while index < length and text[index] != "\n":
                index += 1
            continue
        if char == "/" and following == "*":
            index += 2
            while index + 1 < length and not (text[index] == "*" and text[index + 1] == "/"):
                index += 1
            index += 2
            continue
        out.append(char)
        index += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def load_json(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return json.loads(strip_jsonc(text))


def relative_parts(base_dir: str, value: str) -> list[str]:
    target = posixpath.normpath(posixpath.join(base_dir, value.replace("\\", "/")))
    if target in ("", ".") or target.startswith("../") or target == "..":
        return []
    return [part for part in PurePosixPath(target).parts if part not in ("", ".")]


def resolve_local_file(root: Path, base_dir: str, spec: str) -> str | None:
    parts = relative_parts(base_dir, spec)
    if not parts:
        return None
    base = posixpath.join(*parts)
    candidates = [base] if Path(base).suffix in FILE_SUFFIXES else []
    candidates.extend(f"{base}{suffix}" for suffix in FILE_SUFFIXES)
    candidates.extend((f"{base}/index.ts", f"{base}/index.tsx"))
    for candidate in candidates:
        if (root / candidate).is_file():
            return candidate
    return None


def is_file_reference(value: str) -> bool:
    cleaned = value.strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return (
        "/" not in cleaned
        and not any(char in cleaned for char in "*?")
        and cleaned.endswith((*FILE_SUFFIXES, ".md"))
    )


def add_path(rel: str, dirs: set[str], files: set[str]) -> None:
    cleaned = rel.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("../") or cleaned == "..":
        return
    parts = [part for part in PurePosixPath(cleaned).parts if part not in ("", ".")]
    # npm ci supplies dependencies inside the image.
    if not parts or parts[0] == "node_modules":
        return
    if len(parts) == 1 and is_file_reference(parts[0]):
        files.add(parts[0])
    elif "*" not in parts[0] and "?" not in parts[0]:
        dirs.add(parts[0])


def add_include_pattern(pattern: str, dirs: set[str], files: set[str]) -> None:
    first = pattern.split("/", 1)[0].strip()
    if first in NON_BUILD_INCLUDE_ROOTS or not first or first.startswith("."):
        return
    if "/" not in pattern and is_file_reference(first):
        files.add(first)
    elif "*" not in first and "?" not in first:
        dirs.add(first)


def source_files(root: Path, directory: str):
    base = root / directory
    if not base.is_dir():
        return
    for path in sorted(base.rglob("*")):
        if any(part in SKIPPED_DIRS for part in path.relative_to(base).parts):
            continue
        if path.is_file() and path.suffix in SOURCE_SUFFIXES:
            yield path


def collect_requirements(root: Path) -> tuple[set[str], set[str]]:
    dirs: set[str] = set()
    files: set[str] = set()

    for config_name in VITE_CONFIG_FILES:
        config_path = root / config_name
        if not config_path.is_file():
            continue
        text = config_path.read_text(encoding="utf-8")
        for match in VITE_RESOLVE_RE.finditer(text):
            add_path(match.group(2), dirs, files)
        for match in VITE_PUBLIC_DIR_RE.finditer(text):
            add_path(match.group(2), dirs, files)
        for match in LOCAL_IMPORT_RE.finditer(text):
            resolved = resolve_local_file(root, ".", match.group(2))
            if resolved:
                add_path(resolved, dirs, files)

    tsconfig_path = root / "tsconfig.json"
    if tsconfig_path.is_file():
        tsconfig = load_json(tsconfig_path)
        for targets in tsconfig.get("compilerOptions", {}).get("paths", {}).values():
            for target in targets:
                add_path(target, dirs, files)
        for pattern in tsconfig.get("include", []):
            add_include_pattern(pattern, dirs, files)

    node_tsconfig_path = root / "tsconfig.node.json"
    if node_tsconfig_path.is_file():
        for pattern in load_json(node_tsconfig_path).get("include", []):
            add_include_pattern(pattern, dirs, files)

    package_path = root / "package.json"
    if package_path.is_file():
        workspaces = load_json(package_path).get("workspaces", [])
        if isinstance(workspaces, dict):
            workspaces = workspaces.get("packages", [])
        for pattern in workspaces or []:
            for match in root.glob(pattern):
                if match.is_dir() and "node_modules" not in match.parts:
                    add_path(match.relative_to(root).as_posix(), dirs, files)

    pending = sorted(dirs)
    scanned: set[Path] = set()
    while pending:
        directory = pending.pop()
        for path in source_files(root, directory):
            if path in scanned:
                continue
            scanned.add(path)
            text = path.read_text(encoding="utf-8", errors="ignore")
            relative_file = path.relative_to(root).as_posix()
            base_dir = posixpath.dirname(relative_file)
            for match in GLOB_RE.finditer(text):
                parts = relative_parts(base_dir, match.group(2))
                if not parts or "*" in parts[0] or "?" in parts[0]:
                    continue
                if parts[0] not in dirs:
                    dirs.add(parts[0])
                    pending.append(parts[0])

    return dirs, files


def dockerignore_rules(root: Path) -> tuple[str | None, dict[str, int], dict[str, int]]:
    lines = (root / DOCKERIGNORE).read_text(encoding="utf-8").splitlines()
    first_rule: str | None = None
    included: dict[str, int] = {}
    excluded: dict[str, int] = {}
    for number, raw in enumerate(lines, start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if first_rule is None:
            first_rule = line
        if line.startswith("!"):
            included[line] = number
        else:
            excluded[line] = number
    return first_rule, included, excluded


def check(root: Path = ROOT) -> list[str]:
    dirs, files = collect_requirements(root)
    first_rule, included, excluded = dockerignore_rules(root)
    errors: list[str] = []
    if first_rule != "**":
        errors.append(f"{DOCKERIGNORE}: expected the first rule to deny all files: **")
    for directory in sorted(dirs):
        include_dir = f"!{directory}/"
        include_children = f"!{directory}/**"
        for required in (include_dir, include_children):
            if required not in included:
                errors.append(f"{DOCKERIGNORE}: missing frontend build input: {required}")
        exclusions = (
            f"{directory}/**/node_modules/",
            f"{directory}/**/coverage/",
        )
        for excluded_path in exclusions:
            if excluded_path not in excluded:
                errors.append(
                    f"{DOCKERIGNORE}: missing frontend build exclusion: {excluded_path}"
                )
            elif include_children in included and excluded[excluded_path] < included[include_children]:
                errors.append(
                    f"{DOCKERIGNORE}: exclusion must follow includes: {excluded_path}"
                )
    for file_path in sorted(files):
        required = f"!{file_path}"
        if required not in included:
            errors.append(f"{DOCKERIGNORE}: missing frontend build input: {required}")
    return errors


def main(root: Path = ROOT) -> int:
    errors = check(root)
    for error in errors:
        print(error)
    dirs, files = collect_requirements(root)
    print(
        "check_frontend_docker_context: "
        f"{len(dirs)} source roots, {len(files)} root files, {len(errors)} errors"
    )
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
