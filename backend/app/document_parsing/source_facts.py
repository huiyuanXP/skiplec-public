"""Share source measurements across all candidates in one validation batch."""

import math
import os
import subprocess
from functools import partial
from typing import Any

from app.kernel.artifacts import Artifact, ArtifactStoreError, _head_matches_ref, _lineage_inputs, _reference_abs_path
from app.kernel.validation import ValidationContext
from app.media_processing.image_comparator import is_image_file
from app.notes import source_materials_state as materials
from app.shared.path_helper import UniversalFileHandler
from app.shared.pdf import PdfError, open_pdf
from app.shared.pdf_manifest import pdf_hash_for_name, read_pdf_manifest
from app.transcription.chunks import _duration


def reference_path(ctx: ValidationContext, relative: str) -> str | None:
    try:
        return _reference_abs_path(ctx.folder, {"path": relative})
    except ArtifactStoreError:
        return None


def pdf_info(ctx: ValidationContext, relative: str) -> tuple[int | None, int | None]:
    """Keep the byte size and page count so source and slide checks share one PDF read."""

    def measure() -> tuple[int | None, int | None]:
        path = reference_path(ctx, relative)
        data = UniversalFileHandler.read_bytes(path, strict=True) if path else None
        if data is None:
            return None, None
        try:
            with open_pdf(data) as document:
                pages = document.page_count
        except PdfError:
            pages = 0
        return len(data), pages or None

    return ctx.memo(f"pdf_info:{relative}", measure)


def slide_heads(ctx: ValidationContext) -> list[Artifact]:
    return ctx.memo("slide_heads", lambda: ctx.store.list_heads(ctx.workspace, kind="source.slides"))


def _manifest(ctx: ValidationContext) -> dict[str, dict[str, Any]]:
    return ctx.memo("pdf_manifest", lambda: read_pdf_manifest(ctx.folder))


def has_decks(ctx: ValidationContext) -> bool:
    """Check source availability without downloading PDFs to measure their length."""
    return bool(_manifest(ctx) or slide_heads(ctx))


def _registered_decks(ctx: ValidationContext) -> tuple[dict[str, Artifact], dict[str, str]]:
    """Index current files by upload name and link their manifest IDs to the same heads."""

    def collect() -> tuple[dict[str, Artifact], dict[str, str]]:
        heads = slide_heads(ctx)
        if not heads:
            return {}, {}
        originals = {
            item.relative_path: item.original_name
            for item in materials.read_state(ctx.folder) or []
            if item.role == "slides"
        }
        by_name = {
            name: deck.lower()
            for deck, entry in _manifest(ctx).items()
            for name in (entry.get("original_name"), entry.get("hash_name"))
            if isinstance(name, str)
        }
        decks = {}
        aliases = {}
        for head in heads:
            ref = head.content_ref or {}
            relative = ref.get("path") or head.key
            if not relative.lower().endswith(".pdf"):
                continue
            name = originals.get(relative) or (ref.get("metadata") or {}).get("filename") or os.path.basename(relative)
            deck = pdf_hash_for_name(name)
            decks[deck] = head
            manifest_id = by_name.get(name) or by_name.get(relative)
            if manifest_id and manifest_id != deck:
                aliases[manifest_id] = deck
        return decks, aliases

    return ctx.memo("registered_decks", collect)


def _read_decks(ctx: ValidationContext) -> dict[str, int | None]:
    def count(pages: object, relative: str) -> int | None:
        if isinstance(pages, int) and not isinstance(pages, bool) and pages > 0:
            return pages
        return pdf_info(ctx, relative)[1]

    counts: dict[str, int | None] = {}
    if slide_heads(ctx):
        registered, _ = _registered_decks(ctx)
        for deck, head in registered.items():
            ref = head.content_ref or {}
            counts[deck] = count((ref.get("metadata") or {}).get("pages"), ref.get("path") or head.key)
    else:
        for deck, entry in _manifest(ctx).items():
            name = entry.get("hash_name") or entry.get("original_name") or f"{deck}.pdf"
            counts[deck.lower()] = count(entry.get("pages"), name)
    return counts


def deck_counts(ctx: ValidationContext) -> dict[str, int | None]:
    """Retain registered IDs even when only some of the PDFs are readable."""
    return ctx.memo("deck_counts", lambda: _read_decks(ctx))


def deck_pages(ctx: ValidationContext) -> dict[str, int]:
    return ctx.memo("deck_pages", lambda: {k: n for k, n in deck_counts(ctx).items() if n is not None})


def deck_aliases(ctx: ValidationContext, manifest_aliases: dict[str, str] | None = None) -> dict[str, str]:
    def resolve() -> dict[str, str]:
        aliases = materials.pdf_hash_aliases(ctx.folder) if manifest_aliases is None else manifest_aliases
        registered, matched = _registered_decks(ctx)
        current = registered.keys() if registered else _manifest(ctx).keys()
        if not current:
            return aliases
        links = {**aliases, **materials.read_pdf_hash_aliases(ctx.folder), **matched}
        resolved = {}
        for source in links:
            target = source
            seen: set[str] = set()
            # A filename can become current again after several renames.
            while target not in current and target in links and target not in seen:
                seen.add(target)
                target = links[target]
            if target != source and target not in seen:
                resolved[source] = target
        return resolved

    return ctx.memo("deck_aliases", resolve)


def total_deck_pages(ctx: ValidationContext) -> int | None:
    def total() -> int | None:
        pages = deck_pages(ctx)
        return sum(pages.values()) if pages and len(pages) == len(deck_counts(ctx)) else None

    return ctx.memo("total_deck_pages", total)


def probe_duration(path: str) -> float | None:
    # Recordings can be gigabytes, so a file held only in object storage counts as unknown.
    if not os.path.isfile(path):  # local-ok: measure only files already on this disk
        return None
    try:
        return _duration(path)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def valid_duration(value: object) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0:
        return float(value)
    return None


def stored_duration(head: Artifact) -> float | None:
    return valid_duration(((head.content_ref or {}).get("metadata") or {}).get("duration_sec"))


def _local_duration(ctx: ValidationContext, head: Artifact) -> float | None:
    ref = head.content_ref or {}
    path = reference_path(ctx, ref.get("path") or head.key)
    return ctx.memo(f"duration:{path}", partial(probe_duration, path)) if path else None


def _audio_duration(ctx: ValidationContext, source: Artifact, audio: list[Artifact]) -> float | None:
    for head in audio:
        duration = stored_duration(head)
        if duration is None:
            continue
        refs = [
            ref
            for ref in _lineage_inputs(head.input_lineage)
            if isinstance(ref, dict) and ref.get("kind") == "source.recording"
        ]
        # Older extractions cite every recording. The MP3 shares its video's basename.
        if len(refs) > 1:
            stem = os.path.splitext(head.key)[0]
            refs = [ref for ref in refs if os.path.splitext(str(ref.get("key")))[0] == stem]
        if len(refs) != 1 or refs[0].get("key") != source.key:
            continue
        if _head_matches_ref(ctx.store, ctx.workspace, source, refs[0]):
            return duration
    return None


def _recording_duration(ctx: ValidationContext) -> float | None:
    sources = ctx.store.list_heads(ctx.workspace, kind="source.recording")
    audio = ctx.store.list_heads(ctx.workspace, kind="recording.audio")
    if not sources:
        durations = (stored_duration(head) or _local_duration(ctx, head) for head in audio)
        return max((value for value in durations if value is not None), default=None)

    # Replaced recordings stay registered, so a bound requires a measurement for each one.
    known = []
    for source in sources:
        duration = stored_duration(source) or _audio_duration(ctx, source, audio) or _local_duration(ctx, source)
        if duration is None:
            return None
        known.append(duration)
    return max(known)


def recording_duration(ctx: ValidationContext) -> float | None:
    return ctx.memo("recording_duration", lambda: _recording_duration(ctx))


def frame_files(ctx: ValidationContext) -> frozenset[str]:
    def images() -> frozenset[str]:
        paths = UniversalFileHandler.list_files(os.path.join(ctx.folder, "frames"), strict=True)
        return frozenset(os.path.basename(path) for path in paths if is_image_file(path))

    return ctx.memo("frame_files", images)
