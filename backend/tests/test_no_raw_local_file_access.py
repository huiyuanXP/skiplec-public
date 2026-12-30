"""
Static analysis test: ensure no raw local file I/O on user data paths.

All user data file operations MUST go through UniversalFileHandler.
Temporary worker I/O (ffmpeg, PDF conversion) is allowed with a
``# local-ok: <reason>`` comment on the same line.
"""

import re
from pathlib import Path

import pytest

# Directories that handle user data and must use UniversalFileHandler
_SCANNED_DIRS = [
    "backend/app/document_parsing",
    "backend/app/media_processing",
    "backend/app/note_generation",
    "backend/app/llm",
]

# Files that are allowed to use raw file I/O
_WHITELISTED_FILES = {
    "path_helper.py",       # UniversalFileHandler implementation
    "s3_service.py",        # S3 implementation itself
    "conftest.py",          # Test configuration
}

# Forbidden patterns — each maps to a human-readable replacement suggestion
_FORBIDDEN_PATTERNS: list[tuple[re.Pattern, str]] = [
    (
        re.compile(r"\bos\.listdir\s*\("),
        "os.listdir() -> use UniversalFileHandler.list_files()",
    ),
    (
        re.compile(r"\bos\.path\.exists\s*\("),
        "os.path.exists() -> use UniversalFileHandler.ensure_file() or has_any_files()",
    ),
    (
        re.compile(r"\bos\.path\.isfile\s*\("),
        "os.path.isfile() -> use UniversalFileHandler.ensure_file()",
    ),
    (
        re.compile(r"\bos\.path\.isdir\s*\("),
        "os.path.isdir() -> use UniversalFileHandler.has_any_files()",
    ),
    (
        re.compile(r"\bImage\.open\s*\("),
        "Image.open() -> call UniversalFileHandler.ensure_file() before opening",
    ),
]

# Opt-out marker — lines containing this are allowed
_LOCAL_OK_MARKER = "# local-ok:"


def _is_whitelisted(file_path: Path) -> bool:
    """Check if a file is in the whitelist."""
    return file_path.name in _WHITELISTED_FILES


def _is_test_file(file_path: Path) -> bool:
    """Check if a file is a test file."""
    return file_path.name.startswith("test_") or file_path.name.endswith("_test.py")


def _is_main_block(line: str, lines: list[str], line_idx: int) -> bool:
    """Check if the current line is inside an ``if __name__ == '__main__'`` block.

    Simple heuristic: scan upward for the guard and check indentation.
    """
    current_indent = len(line) - len(line.lstrip())
    if current_indent == 0:
        return False

    for i in range(line_idx - 1, max(line_idx - 80, -1), -1):
        candidate = lines[i]
        if re.match(r'^if\s+__name__\s*==\s*["\']__main__["\']', candidate):
            return True
        # If we hit a non-indented, non-empty line that is not the guard, stop
        stripped = candidate.strip()
        if stripped and not candidate.startswith(" ") and not candidate.startswith("\t"):
            return False
    return False


def _scan_file(file_path: Path) -> list[str]:
    """Scan a single Python file for forbidden patterns.

    Returns a list of violation strings.
    """
    violations: list[str] = []
    try:
        text = file_path.read_text(encoding="utf-8")
    except Exception:
        return violations

    lines = text.splitlines()
    for line_num, line in enumerate(lines, start=1):
        stripped = line.strip()

        # Skip comments and blank lines
        if not stripped or stripped.startswith("#"):
            continue

        # Skip lines with explicit opt-out marker
        if _LOCAL_OK_MARKER in line:
            continue

        for pattern, suggestion in _FORBIDDEN_PATTERNS:
            if pattern.search(line):
                # Skip if inside __main__ block
                if _is_main_block(line, lines, line_num - 1):
                    continue

                violations.append(
                    f"  {file_path}:{line_num}  {stripped!r}\n"
                    f"    -> Raw local file I/O detected. {suggestion}\n"
                    f"    -> If intentional temporary worker I/O, add '# local-ok: <reason>' comment."
                )
    return violations


def _collect_python_files() -> list[Path]:
    """Collect all Python files from scanned directories."""
    project_root = Path(__file__).resolve().parent.parent.parent
    files: list[Path] = []
    for rel_dir in _SCANNED_DIRS:
        scan_dir = project_root / rel_dir
        if scan_dir.exists():
            files.extend(scan_dir.rglob("*.py"))
    return files


def test_no_raw_local_file_access():
    """All user-data file I/O must go through UniversalFileHandler.

    Scans backend/app/{document_parsing,media_processing,note_generation,llm}
    for forbidden raw file operations. Allowed exceptions:
    - path_helper.py, s3_service.py (handler/S3 implementations)
    - Test files and conftest.py
    - Lines with ``# local-ok: <reason>`` comment
    - Code inside ``if __name__ == '__main__'`` blocks
    """
    all_files = _collect_python_files()
    assert all_files, "No Python files found to scan — check _SCANNED_DIRS paths"

    violations: list[str] = []
    for file_path in sorted(all_files):
        if _is_whitelisted(file_path) or _is_test_file(file_path):
            continue
        violations.extend(_scan_file(file_path))

    if violations:
        report = "\n".join(violations)
        pytest.fail(
            f"Found {len(violations)} raw local file I/O violation(s):\n\n{report}"
        )
