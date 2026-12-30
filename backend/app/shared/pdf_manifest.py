"""Read a note's PDF manifest and identify the reader copies of uploaded PDFs."""

import hashlib
import json
import os
from collections.abc import Collection, Mapping
from typing import Any

from app.shared.path_helper import StorageReadError, UniversalFileHandler


class PdfManifestDamaged(StorageReadError):
    def __init__(self) -> None:
        super().__init__("The PDF list of this note is damaged. Regenerate its slides to rebuild it.")


def _reject_non_json_number(_value: str) -> None:
    raise PdfManifestDamaged()


def parse_pdf_manifest(raw: str | bytes | None) -> dict[str, dict[str, Any]]:
    if raw is None:
        return {}
    try:
        text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
        data = json.loads(text, parse_constant=_reject_non_json_number)
    except (ValueError, RecursionError) as exc:
        raise PdfManifestDamaged() from exc
    if not isinstance(data, dict):
        raise PdfManifestDamaged()
    for entry in data.values():
        if not isinstance(entry, dict):
            raise PdfManifestDamaged()
        if any(not isinstance(entry.get(key, ""), str) for key in ("original_name", "hash_name")):
            raise PdfManifestDamaged()
        aliases = entry.get("aliases", [])
        if not isinstance(aliases, list) or any(not isinstance(alias, str) for alias in aliases):
            raise PdfManifestDamaged()
        pages = entry.get("pages", 0)
        if type(pages) is not int or pages < 0:
            raise PdfManifestDamaged()
    return data


def read_pdf_manifest(folder_path: str, files: Collection[str] | None = None) -> dict[str, dict[str, Any]]:
    if files is not None and "pdf_manifest.json" not in files:
        return {}
    try:
        raw = UniversalFileHandler.read_current_file(os.path.join(folder_path, "pdf_manifest.json"))
    except UnicodeDecodeError as exc:
        raise PdfManifestDamaged() from exc
    return parse_pdf_manifest(raw)


def pdf_hash_for_name(name: str) -> str:
    return hashlib.sha256(name.encode("utf-8")).hexdigest()[:8]


def derived_hash_copies(names: Collection[str]) -> dict[str, str]:
    """A hash-shaped name alone can be an original upload."""
    pdfs = {name for name in names if name.lower().endswith(".pdf")}
    return {copy: name for name in pdfs if (copy := f"{pdf_hash_for_name(name)}.pdf") in pdfs and copy != name}


def manifest_names(manifest: Mapping[str, dict[str, Any]]) -> tuple[dict[str, str], set[str], list[str]]:
    names: dict[str, str] = {}
    hash_names: set[str] = set()
    ordered_names: list[str] = []
    for entry in manifest.values():
        hash_name = entry.get("hash_name")
        if not hash_name:
            continue
        lowered_hash = hash_name.lower()
        cleaned = entry.get("original_name", "").strip()
        if cleaned:
            names[lowered_hash] = cleaned
            if lowered_hash != cleaned.lower():
                hash_names.add(lowered_hash)
            if lowered_hash.endswith(".pdf"):
                ordered_names.append(cleaned)
        else:
            hash_names.add(lowered_hash)
    return names, hash_names, ordered_names


def source_pdf_names(
    folder_path: str, files: Collection[str]
) -> tuple[dict[str, str], set[str], dict[str, str]]:
    """Keep material migration and legacy artifact registration consistent during recovery."""
    try:
        originals, copies, _ = manifest_names(read_pdf_manifest(folder_path, files))
    except PdfManifestDamaged:
        recovered = derived_hash_copies(files)
        return {}, set(recovered), recovered
    return originals, copies, {}
