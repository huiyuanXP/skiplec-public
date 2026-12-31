"""Persisted source-material state for notes and the one-time migration that builds it.

A finished note stores its source materials in `.source_materials.json` inside the task folder.
The file records each material's role, stored relative path, original filename and storage keys.
It is the single source of truth for a note's materials. When the file is absent, `ensure_state`
builds it from the parse task inputs (or, for notes without task inputs, from the material files
in the folder root) and writes it. Task inputs are visited newest first, so recordings appear
newest first with each recording's subtitles right after it. Entries whose file is gone stay
listed as absent.

Every read through `ensure_state` also supplements an existing state: recording and subtitle
entries named by parse task inputs whose file is present in the folder and missing from the
state are merged in with `with_recordings`. Slide entries are left to the initial migration and
files no longer in the folder are not added back.

`current_materials` chooses the entries in effect. Slides keep upload order; the first present
recording is the current recording; a subtitle belongs to the current recording when it sits
between that recording and the next one. Subtitles before the first recording belong to the
first recording, and a note with no recordings selects subtitles the same way as before.

`sync_pdf_manifest` updates `pdf_manifest.json` when stepwise slide parsing commits new slides,
so the note's PDF panel and citation hashes describe the current slide sources. Replacing a PDF
records `pdf_hash_aliases` in `.source_materials.json`; `sync_pdf_manifest` follows those mappings
and carries old hashes into the new entry's `aliases`.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable, Mapping
from contextlib import nullcontext
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal, TypeGuard

from app.document_parsing.source_files import (
    MEDIA_EXTENSIONS,
    RESERVED_FILES,
    SLIDES_EXTENSIONS,
    SOURCE_MATERIALS_FILE,
    SUBTITLE_EXTENSIONS,
    MaterialRole,
)
from app.document_parsing.task_service import Task
from app.kernel.artifacts import pin_source_references, workspace_for_task_folder
from app.notes.note_helpers import _get_task_lock, _is_auxiliary_note_file, _is_note_file
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler, build_s3_key
from app.shared.pdf import PdfError, open_pdf
from app.shared.pdf_manifest import (
    PdfManifestDamaged,
    manifest_names,
    parse_pdf_manifest,
    pdf_hash_for_name,
    read_pdf_manifest,
    source_pdf_names,
)

logger = get_logger(__name__)

MaterialKind = Literal["slides", "media"]

STATE_VERSION = 1
_PDF_HASH_ALIASES_KEY = "pdf_hash_aliases"

_ROLE_ORDER: dict[str, int] = {"slides": 0, "media": 1, "subtitle": 2}
_ROLE_KIND: dict[str, MaterialKind] = {"slides": "slides", "media": "media", "subtitle": "media"}
_SKIPPED_FILES = RESERVED_FILES | frozenset(
    {"paper_reader_translations.json", "paper_reader_lens_workspace.json"}
)
_PDF_HASH_COPY = re.compile(r"^[0-9a-f]{8}\.pdf$")
_HASH_ID = re.compile(r"^[0-9a-f]{8}$")


@dataclass(frozen=True)
class MaterialEntry:
    """One material's persisted identity inside a note folder."""

    role: MaterialRole
    relative_path: str
    original_name: str
    keys: tuple[str, ...]

    def as_dict(self) -> dict[str, Any]:
        return {
            "role": self.role,
            "relative_path": self.relative_path,
            "original_name": self.original_name,
            "keys": list(self.keys),
        }


def current_materials(entries: list[MaterialEntry], role: MaterialRole, available: set[str]) -> list[MaterialEntry]:
    """Slides follow upload order; recordings pair with the subtitles between them."""
    if role == "subtitle":
        return _current_subtitles(entries, available)
    candidates = [entry for entry in entries if entry.role == role]
    present = [entry for entry in candidates if entry.relative_path in available]
    if role == "slides":
        return present
    return (present or candidates)[:1]


def _current_subtitles(entries: list[MaterialEntry], available: set[str]) -> list[MaterialEntry]:
    """Subtitles after the current recording and before the next recording.

    Pairs positions over the complete entry list, trashed entries included, then prefers a
    present file. Subtitles before the first recording belong to that recording. With no
    recordings listed, subtitle selection keeps returning the first subtitle.
    """
    if not any(entry.role == "media" for entry in entries):
        candidates = [entry for entry in entries if entry.role == "subtitle"]
        present = [entry for entry in candidates if entry.relative_path in available]
        return (present or candidates)[:1]
    current = current_materials(entries, "media", available)[0]
    index = entries.index(current)
    start = max((i for i, entry in enumerate(entries[:index]) if entry.role == "media"), default=-1) + 1
    end = next((i for i in range(index + 1, len(entries)) if entries[i].role == "media"), len(entries))
    candidates = [entry for entry in entries[start:end] if entry.role == "subtitle"]
    present = [entry for entry in candidates if entry.relative_path in available]
    return (present or candidates)[:1]


def with_recordings(entries: list[MaterialEntry], added: Iterable[MaterialEntry]) -> list[MaterialEntry]:
    """Merge supplemented recording and subtitle entries before the existing recordings.

    ``added`` lists recordings newest first, each followed by its subtitles. Entries whose role
    and relative path already exist are skipped. Subtitles that sat before the first existing
    recording move right after it, so they stay paired with that recording rather than the new
    ones. Slide entries keep their relative order.
    """
    known = {(entry.role, entry.relative_path) for entry in entries}
    fresh: list[MaterialEntry] = []
    for entry in added:
        identity = (entry.role, entry.relative_path)
        if identity in known:
            continue
        known.add(identity)
        fresh.append(entry)
    if not fresh:
        return list(entries)
    first_recording = next((i for i, entry in enumerate(entries) if entry.role == "media"), None)
    if first_recording is None:
        return [*entries, *fresh]
    earlier_subtitles = [entry for entry in entries[:first_recording] if entry.role == "subtitle"]
    leading = [entry for entry in entries[:first_recording] if entry.role != "subtitle"]
    recording = entries[first_recording]
    return [*leading, *fresh, recording, *earlier_subtitles, *entries[first_recording + 1 :]]


# --- Path and key helpers ---------------------------------------------------------------


def _safe_relative(value: Any) -> TypeGuard[str]:
    return (
        isinstance(value, str)
        and bool(value)
        and value == os.path.basename(value)
        and not value.startswith(".")
        and "/" not in value
        and "\\" not in value
        and ".." not in value
        and len(value) <= 255
    )


def relative_from_input_key(username: str | None, task_folder: str, key: str) -> str | None:
    """Root filename a parse task key points to inside this note folder."""
    cleaned = str(key or "").strip()
    if not cleaned:
        return None
    relative: str | None = None
    if username:
        for prefix in (
            f"users/{username}/tasks/{task_folder}/",
            f"users/{username}/task/{task_folder}/",
            f"{username}/task/{task_folder}/",
        ):
            if cleaned.startswith(prefix):
                relative = cleaned[len(prefix) :]
                break
    if relative is None:
        match = re.search(rf"(?:^|/)(?:tasks|task)/{re.escape(task_folder)}/([^/]+)$", cleaned)
        if match:
            relative = match.group(1)
    return relative if _safe_relative(relative) else None


def task_belongs_to_folder(task: Task, task_folder: str) -> bool:
    if task.short_id == task_folder or task.id == task_folder:
        return True
    result = task.result if isinstance(task.result, dict) else {}
    workflow = result.get("workflow")
    return isinstance(workflow, dict) and workflow.get("task_folder") == task_folder


def _is_stepwise_source(task: Task) -> bool:
    result = task.result if isinstance(task.result, dict) else {}
    workflow = result.get("workflow")
    return isinstance(workflow, dict) and bool(workflow.get("stepwise_source"))


def _canonical_key(username: str | None, task_folder: str, relative: str) -> str:
    return build_s3_key(username, task_folder, relative) if username else relative


def _task_list(tasks: Iterable[Task] | Mapping[str, Task]) -> list[Task]:
    values = list(tasks.values()) if isinstance(tasks, Mapping) else list(tasks)
    return sorted(values, key=lambda task: task.created_at or datetime.min, reverse=True)


# --- PDF manifest helpers ---------------------------------------------------------------


def manifest_original_filenames(folder_path: str, files: set[str] | None = None) -> list[str]:
    """Original PDF names recorded in `pdf_manifest.json`, in manifest order."""
    return manifest_names(read_pdf_manifest(folder_path, files))[2]


def _entry_aliases(entry: Mapping[str, Any]) -> list[str]:
    aliases: list[str] = []
    for value in entry.get("aliases", []):
        alias = value.strip().lower()
        if _HASH_ID.fullmatch(alias) and alias not in aliases:
            aliases.append(alias)
    return aliases


def _clean_aliases(values: Iterable[str], current_hash: str, current_hashes: set[str]) -> list[str]:
    aliases: list[str] = []
    for value in values:
        alias = value.strip().lower()
        if _HASH_ID.fullmatch(alias) and alias != current_hash and alias not in current_hashes and alias not in aliases:
            aliases.append(alias)
    return aliases


def _clean_pdf_alias_map(value: Any) -> dict[str, str]:
    if not isinstance(value, Mapping):
        return {}
    aliases: dict[str, str] = {}
    for old_hash, new_hash in value.items():
        if not isinstance(old_hash, str) or not isinstance(new_hash, str):
            continue
        source = old_hash.strip().lower()
        target = new_hash.strip().lower()
        if _HASH_ID.fullmatch(source) and _HASH_ID.fullmatch(target) and source != target and source not in aliases:
            aliases[source] = target
    return aliases


def _manifest_alias_map(manifest: Mapping[str, dict[str, Any]]) -> dict[str, str]:
    """Map historical PDF hash IDs to the current manifest hash IDs that own them."""
    current = {key.strip().lower() for key in manifest if key.strip()}
    aliases: dict[str, str] = {}
    for hash_id, entry in manifest.items():
        target = hash_id.strip().lower()
        if not target:
            continue
        for alias in _entry_aliases(entry):
            if alias != target and alias not in current and alias not in aliases:
                aliases[alias] = target
    return aliases


def pdf_hash_aliases(folder_path: str, files: set[str] | None = None) -> dict[str, str]:
    """Historical PDF hash IDs mapped to the current manifest hash that replaced them.

    The aliases feed model inputs, so an unreadable manifest raises StorageReadError.
    """
    return _manifest_alias_map(read_pdf_manifest(folder_path, files))


def read_pdf_hash_aliases(folder_path: str) -> dict[str, str]:
    """Historical PDF hash IDs explicitly mapped to their replacement when a material was replaced."""
    raw = UniversalFileHandler.read_file(_state_path(folder_path), strict=True)
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    if not isinstance(data, dict) or data.get("version") != STATE_VERSION:
        return {}
    return _clean_pdf_alias_map(data.get(_PDF_HASH_ALIASES_KEY))


def _pdf_page_count(folder_path: str, relative: str) -> int:
    """Page count of a stored PDF when readable; 0 lets readers measure it from the file."""
    try:
        data = UniversalFileHandler.read_bytes(os.path.join(folder_path, relative))
        if not data:
            return 0
        with open_pdf(data) as document:
            return document.page_count
    except (OSError, StorageReadError, PdfError) as error:
        logger.debug("Could not read PDF page count for %s: %s", relative, error)
        return 0


def sync_pdf_manifest(folder_path: str, sources: list[tuple[str, str]]) -> None:
    """Make `pdf_manifest.json` describe the current PDF slide sources.

    ``sources`` pairs each stored root filename with its original upload filename. The manifest's
    ``hash_name`` points at the stored material file, so the note's PDF panel loads the current
    PDF directly. ``pages`` is measured from the stored file (0 when unreadable), so a replaced
    PDF never keeps the previous file's page count. Replaced PDFs' old hashes and earlier aliases
    move to ``aliases`` on the new entry using the old-to-new mapping recorded by
    ``replace_material``, letting kept note citations resolve to the current PDF. A previous
    derived hash copy is removed once the manifest is written.
    """
    manifest_path = os.path.join(folder_path, "pdf_manifest.json")
    old_raw = UniversalFileHandler.read_bytes(manifest_path, strict=True)
    try:
        old_manifest = parse_pdf_manifest(old_raw)
    except PdfManifestDamaged:
        logger.warning("Rebuilding damaged PDF manifest at %s", manifest_path)
        old_manifest = {}
    _, old_hash_names, _ = manifest_names(old_manifest)

    source_names: set[str] = set()
    current_hashes: set[str] = set()
    new_items: list[tuple[str, dict[str, Any]]] = []
    for relative, original in sources:
        if not _safe_relative(relative) or not relative.lower().endswith(".pdf"):
            continue
        source_names.add(relative.lower())
        original_name = original.strip() or relative
        hash_id = pdf_hash_for_name(original_name)
        if hash_id in current_hashes:
            continue
        current_hashes.add(hash_id)
        new_items.append(
            (
                hash_id,
                {
                    "original_name": original_name,
                    "hash_name": relative,
                    "pages": _pdf_page_count(folder_path, relative),
                },
            )
        )

    alias_map = read_pdf_hash_aliases(folder_path)

    def resolve_target(hash_id: str) -> str | None:
        current = hash_id.strip().lower()
        seen: set[str] = set()
        while current not in seen:
            if current in current_hashes:
                return current
            seen.add(current)
            following = alias_map.get(current)
            if not following or following == current:
                return None
            current = following
        return None

    candidates: dict[str, list[str]] = {}

    def add_candidate(target: str, alias: str) -> None:
        bucket = candidates.setdefault(target, [])
        if alias not in bucket:
            bucket.append(alias)

    old_by_hash = {key.strip().lower(): entry for key, entry in old_manifest.items() if key.strip()}
    for old_hash, old_entry in old_by_hash.items():
        target = resolve_target(old_hash)
        if target is None:
            continue
        for alias in _entry_aliases(old_entry):
            add_candidate(target, alias)
        if target != old_hash:
            add_candidate(target, old_hash)
    for historical in alias_map:
        target = resolve_target(historical)
        if target is not None and target != historical:
            add_candidate(target, historical)

    for hash_id, entry in new_items:
        aliases = _clean_aliases(candidates.get(hash_id, []), hash_id, current_hashes)
        if aliases:
            entry["aliases"] = aliases

    new_manifest = dict(new_items)
    payload = json.dumps(new_manifest, ensure_ascii=False, indent=2)
    written = UniversalFileHandler.write_file(
        manifest_path,
        payload,
        require_s3_sync=True,
        sync_search_index=False,
        content_type="application/json",
    )
    if not written:
        _restore_manifest_raw(manifest_path, old_raw)
        raise RuntimeError("Could not store pdf_manifest.json")

    new_names = {entry["hash_name"].lower() for _hash_id, entry in new_items}
    for old_name in sorted(old_hash_names - new_names):
        if old_name in source_names or not _PDF_HASH_COPY.fullmatch(old_name):
            continue
        _remove_superseded_hash_copy(folder_path, old_name)


def _restore_manifest_raw(manifest_path: str, old_raw: bytes | None) -> None:
    try:
        # A rejected upload leaves the prior local file intact. Rewriting it could lose the only copy.
        if UniversalFileHandler.read_bytes(manifest_path, strict=True) == old_raw:
            return
        if old_raw is None:
            restored = UniversalFileHandler.remove(manifest_path, strict=True)
        else:
            restored = UniversalFileHandler.write_bytes(
                manifest_path, old_raw, require_s3_sync=True, content_type="application/json"
            )
        if not restored:
            raise RuntimeError("The previous pdf_manifest.json could not be restored")
    except Exception:
        logger.error("Failed to restore pdf_manifest.json after a failed update", exc_info=True)


def _remove_superseded_hash_copy(folder_path: str, relative: str) -> None:
    try:
        # An upload may have reused a derived copy's name since the previous manifest.
        pin_source_references(workspace_for_task_folder(folder_path), relative)
        if not UniversalFileHandler.remove(os.path.join(folder_path, relative), strict=True):
            logger.warning("Could not remove superseded PDF hash copy %s", relative)
    except Exception:
        logger.warning("Could not remove superseded PDF hash copy %s", relative, exc_info=True)


# --- State file -------------------------------------------------------------------------


def _state_path(folder_path: str) -> str:
    return os.path.join(folder_path, SOURCE_MATERIALS_FILE)


def read_state(folder_path: str) -> list[MaterialEntry] | None:
    """The stored source-material entries, or None when the note has no valid state file yet."""
    raw = UniversalFileHandler.read_file(_state_path(folder_path), strict=True)
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != STATE_VERSION:
        return None
    rows = data.get("materials")
    if not isinstance(rows, list):
        return None
    entries: list[MaterialEntry] = []
    seen: set[tuple[str, str]] = set()
    for row in rows:
        if not isinstance(row, dict):
            return None
        role = row.get("role")
        relative = row.get("relative_path")
        original = row.get("original_name")
        keys = row.get("keys")
        if role not in _ROLE_ORDER or not _safe_relative(relative):
            return None
        if not isinstance(original, str) or not original.strip():
            return None
        if not isinstance(keys, list) or not keys or not all(isinstance(key, str) and key for key in keys):
            return None
        identity = (role, relative)
        if identity in seen:
            return None
        seen.add(identity)
        entries.append(
            MaterialEntry(
                role=role,
                relative_path=relative,
                original_name=original.strip(),
                keys=tuple(keys),
            )
        )
    return entries


def write_state(
    folder_path: str,
    entries: Iterable[MaterialEntry],
    *,
    pdf_hash_aliases: Mapping[str, str] | None = None,
) -> bool:
    if pdf_hash_aliases is None:
        pdf_hash_aliases = read_pdf_hash_aliases(folder_path)
    payload: dict[str, Any] = {
        "version": STATE_VERSION,
        "materials": [entry.as_dict() for entry in entries],
    }
    aliases = _clean_pdf_alias_map(pdf_hash_aliases)
    if aliases:
        payload[_PDF_HASH_ALIASES_KEY] = aliases
    return UniversalFileHandler.write_file(
        _state_path(folder_path),
        json.dumps(payload, ensure_ascii=False, indent=2),
        require_s3_sync=True,
        sync_search_index=False,
        content_type="application/json",
    )


# --- One-time migration -----------------------------------------------------------------


def _migrate_from_task_inputs(
    username: str | None,
    task_folder: str,
    tasks: list[Task],
    manifest_names: Mapping[str, str],
    recovered_copies: Mapping[str, str],
) -> tuple[list[MaterialEntry], bool]:
    found: dict[tuple[str, str], dict[str, Any]] = {}
    saw_refs = False
    for task in tasks:
        if not task_belongs_to_folder(task, task_folder):
            continue
        if _is_stepwise_source(task):
            continue
        result = task.result if isinstance(task.result, dict) else {}
        inputs = result.get("inputs") if isinstance(result, dict) else None
        if not isinstance(inputs, dict):
            continue
        refs: list[tuple[str, str]] = []
        keys_value = inputs.get("keys")
        if isinstance(keys_value, list):
            refs.extend((key, "slides") for key in keys_value if isinstance(key, str) and key.strip())
        file_key = inputs.get("file_key")
        if isinstance(file_key, str) and file_key.strip():
            refs.append((file_key, "media"))
        subtitle_key = inputs.get("subtitle_key")
        if isinstance(subtitle_key, str) and subtitle_key.strip():
            refs.append((subtitle_key, "subtitle"))
        if refs:
            saw_refs = True
        for key, role in refs:
            relative = relative_from_input_key(username, task_folder, key)
            if relative is None:
                continue
            original = recovered_copies.get(relative)
            if original is not None:
                relative = original
            existing = found.setdefault(
                (role, relative),
                {
                    "role": role,
                    "relative_path": relative,
                    "original_name": manifest_names.get(relative.lower(), relative),
                    "keys": [],
                },
            )
            if original is not None:
                # Regeneration uses the first key. Replacement also needs the key still in task inputs.
                canonical = _canonical_key(username, task_folder, relative)
                if canonical not in existing["keys"]:
                    existing["keys"].insert(0, canonical)
            if key not in existing["keys"]:
                existing["keys"].append(key)
    entries = [
        MaterialEntry(
            role=row["role"],
            relative_path=row["relative_path"],
            original_name=row["original_name"],
            keys=tuple(row["keys"]),
        )
        for row in found.values()
    ]
    return entries, saw_refs


def _migrate_from_folder_files(
    username: str | None,
    task_folder: str,
    files: Iterable[str],
    manifest_names: Mapping[str, str],
    manifest_hash_names: set[str],
) -> list[MaterialEntry]:
    lower_files = {name.lower() for name in files}
    entries: list[MaterialEntry] = []
    for relative in sorted(files):
        if not _safe_relative(relative):
            continue
        if _is_note_file(relative) or _is_auxiliary_note_file(relative):
            continue
        lower = relative.lower()
        if lower in _SKIPPED_FILES or lower in manifest_hash_names or lower.startswith("transcription."):
            continue
        extension = os.path.splitext(lower)[1]
        if extension in SLIDES_EXTENSIONS:
            role: MaterialRole = "slides"
        elif extension in MEDIA_EXTENSIONS:
            role = "media"
        elif extension in SUBTITLE_EXTENSIONS:
            role = "subtitle"
        else:
            continue
        # ffmpeg stores a converted audio copy next to a non-mp3 recording.
        if extension == ".mp3":
            stem = lower[: -len(".mp3")]
            if any(
                name != lower and name.startswith(stem + ".") and name[len(stem) :] in MEDIA_EXTENSIONS
                for name in lower_files
            ):
                continue
        entries.append(
            MaterialEntry(
                role=role,
                relative_path=relative,
                original_name=manifest_names.get(lower, relative),
                keys=(_canonical_key(username, task_folder, relative),),
            )
        )
    return entries


def migrate_entries(
    username: str | None,
    task_folder: str,
    folder_path: str,
    files: set[str],
    tasks: Iterable[Task] | Mapping[str, Task],
) -> list[MaterialEntry]:
    """Build the source-material state for a note that does not have a state file yet."""
    originals, copies, recovered = source_pdf_names(folder_path, files)
    entries, saw_refs = _migrate_from_task_inputs(
        username, task_folder, _task_list(tasks), originals, recovered
    )
    if entries or saw_refs:
        return entries
    return _migrate_from_folder_files(
        username, task_folder, files, originals, copies
    )


def _unlisted_recordings(
    username: str | None,
    task_folder: str,
    tasks: list[Task],
    existing: list[MaterialEntry],
    files: set[str],
) -> list[MaterialEntry]:
    """Recording and subtitle task inputs whose file is present but missing from the state.

    PDF manifest names describe PDFs only, so recording and subtitle entries need no manifest.
    """
    candidates, _ = _migrate_from_task_inputs(username, task_folder, tasks, {}, {})
    recorded = {(entry.role, entry.relative_path) for entry in existing}
    return [
        entry
        for entry in candidates
        if entry.role in ("media", "subtitle")
        and entry.relative_path in files
        and (entry.role, entry.relative_path) not in recorded
    ]


def ensure_state(
    *,
    username: str | None,
    task_folder: str,
    folder_path: str,
    files: set[str],
    tasks: Iterable[Task] | Mapping[str, Task],
) -> list[MaterialEntry]:
    """Return the note's persisted entries, migrating or supplementing them when needed."""
    task_list = _task_list(tasks)
    existing = read_state(folder_path)
    if existing is not None and not _unlisted_recordings(
        username, task_folder, task_list, existing, files
    ):
        return existing
    lock = (
        (_get_task_lock(username, task_folder), named_lock(f"materials:{username}:{task_folder}"))
        if username
        else (nullcontext(), nullcontext())
    )
    with lock[0], lock[1]:
        existing = read_state(folder_path)
        if existing is None:
            entries = migrate_entries(username, task_folder, folder_path, files, task_list)
            if not write_state(folder_path, entries):
                raise RuntimeError("Could not save the source material state")
            return entries
        added = _unlisted_recordings(username, task_folder, task_list, existing, files)
        if not added:
            return existing
        merged = with_recordings(existing, added)
        try:
            written = write_state(folder_path, merged)
        except Exception:
            logger.error("Could not save supplemented source material state for %s", task_folder, exc_info=True)
            return merged
        if not written:
            logger.error("Could not save supplemented source material state for %s", task_folder)
        return merged
