"""Bind paid descriptions to the same PDF pages rendered with the current renderer."""

import hashlib
import io
import json
import os
import re
from contextlib import closing
from datetime import UTC
from typing import Any, NamedTuple

from app.kernel.artifacts import (
    Artifact,
    _artifact_abs_path,
    _lineage_inputs,
    get_artifact_store,
    workspace_for_task_folder,
)
from app.note_generation.prompts import picture_prompt
from app.notes import source_materials_state
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.pdf import RENDERER, PdfDocument, PdfError, open_pdf
from app.shared.pdf_manifest import PdfManifestDamaged, read_pdf_manifest
from app.shared.stage_inputs import file_sha256, input_sha256
from app.shared.task_folders import DRAFT_DIR, note_folder

logger = get_logger(__name__)
SLIDES_RENDER_DPI = 300


def picture_input_sha256(image_sha: str) -> str:
    return input_sha256(prompt=picture_prompt, image=image_sha)


class _Deck(NamedTuple):
    sha256: str
    pages: int


def _marker(images: str) -> dict[str, Any]:
    raw = UniversalFileHandler.read_bytes(os.path.join(images, "pages.input.json"), strict=True)
    try:
        marker = json.loads(raw) if raw else None
    except ValueError:
        logger.warning("Invalid slide page marker")
        return {}
    return marker if isinstance(marker, dict) and re.fullmatch(r"[0-9a-f]{64}", str(marker.get("input_sha256"))) else {}


def _matches(expected: str, hashes: list[str]) -> bool:
    return bool(hashes) and input_sha256(pdfs=hashes, dpi=SLIDES_RENDER_DPI) == expected


def _manifest(images: str, expected: str) -> list[_Deck]:
    raw = UniversalFileHandler.read_bytes(os.path.join(images, "previous_decks", "manifest.json"), strict=True)
    if raw is None:
        return []
    try:
        decks = [_Deck(**row) for row in json.loads(raw)]
        if all(
            re.fullmatch(r"[0-9a-f]{64}", d.sha256) and type(d.pages) is int and d.pages >= 0 for d in decks
        ) and _matches(expected, [d.sha256 for d in decks]):
            return decks
    except (TypeError, ValueError):
        pass
    logger.warning("Slide deck manifest does not match the page marker")
    return []


def _read_deck(path: str) -> bytes:
    data = UniversalFileHandler.read_bytes(path, strict=True)
    if data is None:
        raise StorageReadError(f"Could not read {os.path.basename(path)}")
    return data


def verified_slide_page_count(path: str, sha: str | None = None) -> int:
    """A stored offset is trustworthy only for the PDF whose bytes were measured."""
    workspace = workspace_for_task_folder(note_folder(os.path.dirname(path)))
    head = get_artifact_store().head(workspace, "source.slides", os.path.basename(path))
    content = (head.content_ref or {}) if head else {}
    pages = (content.get("metadata") or {}).get("pages")
    if type(pages) is int and pages > 0 and content.get("sha256") == (sha or file_sha256(path)):
        return pages
    return 0


def _measure(path: str, data: bytes) -> _Deck:
    sha = hashlib.sha256(data).hexdigest()
    try:
        with open_pdf(data) as doc:
            pages = doc.page_count
    except PdfError:
        logger.warning("Could not count pages in previous slide deck", exc_info=True)
        pages = verified_slide_page_count(path, sha)
    return _Deck(sha, pages)


def _pdf_names(folder: str) -> list[list[str]]:
    try:
        manifest = read_pdf_manifest(folder)
    except PdfManifestDamaged:
        return []
    return [[entry.get(field, "") for entry in manifest.values()] for field in ("original_name", "hash_name")]


def _order(expected: str, decks: dict[str, _Deck], orders: list[list[str]]) -> list[_Deck]:
    for names in orders:
        candidate = [decks[name] for name in names if name in decks]
        # Appended uploads can already appear in the material list when the old marker is read.
        while candidate:
            if _matches(expected, [d.sha256 for d in candidate]):
                return candidate
            candidate.pop()
    return []


def preserve_slide_deck(folder: str, path: str | None, names: list[str]) -> None:
    """Freeze the verified page offsets once, while all original sources are still readable."""
    images = os.path.join(folder, "slides_img")
    marker = _marker(images)
    if not marker or marker.get("renderer") == RENDERER:
        return
    expected = marker["input_sha256"]
    decks = _manifest(images, expected)
    previous = os.path.join(images, "previous_decks")
    saved = _read_deck(path) if path else None
    first_change = not decks
    if first_change:
        measured = {}
        for name in names:
            source = os.path.join(folder, name)
            measured[name] = _measure(source, saved if source == path and saved is not None else _read_deck(source))
        decks = _order(expected, measured, [names, *_pdf_names(folder)])
        if not decks:
            # Folder-only migration sorts by filename. Separately registered uploads retain their chronology.
            heads = get_artifact_store().list_heads(workspace_for_task_folder(folder), kind="source.slides")
            registered = [head.key for head in sorted(heads, key=lambda head: head.created_at)]
            decks = _order(expected, measured, [registered])
    sha = hashlib.sha256(saved).hexdigest() if saved is not None else None
    if saved is not None and (not decks or any(d.sha256 == sha for d in decks)):
        if not UniversalFileHandler.write_bytes(
            os.path.join(previous, f"{sha}.pdf"), saved, content_type="application/pdf", require_s3_sync=True
        ):
            raise StorageWriteError("Could not save slide deck")
    if first_change and decks:
        payload = json.dumps([deck._asdict() for deck in decks]).encode()
        if not UniversalFileHandler.write_bytes(
            os.path.join(previous, "manifest.json"), payload, content_type="application/json", require_s3_sync=True
        ):
            raise StorageWriteError("Could not save slide deck manifest")


def clear_previous_decks(images: str) -> None:
    for path in UniversalFileHandler.list_files(os.path.join(images, "previous_decks"), strict=True):
        if not UniversalFileHandler.remove(path, strict=True):
            raise StorageWriteError("Could not clear previous slide decks")


def _recover_decks(
    folder: str, expected: str, current: dict[str, _Deck], paths: dict[str, str], heads: list[Artifact]
) -> list[_Deck]:
    """Recover a pre-upgrade change using only source versions named by the published images."""
    workspace = workspace_for_task_folder(folder)
    if _matches(expected, [deck.sha256 for deck in current.values()]):
        return list(current.values())
    entries = source_materials_state.read_state(folder) or []
    orders = [[e.relative_path for e in entries if e.role == "slides"], *_pdf_names(folder), list(current)]
    if order := _order(expected, current, orders):
        return order
    refs = {
        ref["key"]: ref
        for head in heads
        for ref in _lineage_inputs(head.input_lineage)
        if isinstance(ref, dict) and ref.get("kind") == "source.slides"
    }
    originals = {}
    for name, ref in refs.items():
        source = get_artifact_store().get(workspace, "source.slides", name, ref["version"])
        content = (source.content_ref or {}) if source else {}
        sha = ref.get("sha256") or content.get("sha256")
        if not sha:
            if name in current:
                originals[name] = current[name]
            continue
        pages = (content.get("metadata") or {}).get("pages")
        originals[name] = _Deck(sha, pages if isinstance(pages, int) and pages > 0 else 0)
        if content and content.get("type") != "reference":
            paths.setdefault(sha, _artifact_abs_path(workspace, content))
    return _order(expected, originals, [*orders, list(originals)])


def _previous_bytes(folder: str, sha: str, paths: dict[str, str]) -> bytes | None:
    if sha in paths:
        current = _read_deck(paths[sha])
        if hashlib.sha256(current).hexdigest() == sha:
            return current
        raise StorageReadError("Slide deck changed during rendering")
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        return None
    copy = os.path.join(folder, "slides_img", "previous_decks", f"{sha}.pdf")
    data = UniversalFileHandler.read_bytes(copy, strict=True)
    if data is not None:
        if hashlib.sha256(data).hexdigest() != sha:
            raise StorageReadError("Previous slide deck is incomplete")
        return data
    # A reader copy or a retained trash item may still hold a removed upload.
    from app.notes.source_materials import trashed_slide_paths

    for names in _pdf_names(folder):
        for name in names:
            if source_materials_state._safe_relative(name) and name.lower().endswith(".pdf"):
                data = UniversalFileHandler.read_bytes(os.path.join(folder, name), strict=True)
                if data is not None and hashlib.sha256(data).hexdigest() == sha:
                    return data
    for path in trashed_slide_paths(folder):
        data = UniversalFileHandler.read_bytes(path, strict=True)
        if data is not None and hashlib.sha256(data).hexdigest() == sha:
            return data
    return None


def parse_picture_checkpoint(raw: str | bytes | None, name: str) -> dict | None:
    try:
        checkpoint = json.loads(raw) if raw else None
    except ValueError:
        logger.warning("Invalid picture description in %s", name)
        return None
    return checkpoint if isinstance(checkpoint, dict) else None


def _read_checkpoints(images: str) -> dict[str, dict]:
    checkpoints = {}
    for path in UniversalFileHandler.list_files(images, "page_*.json", strict=True):
        name = os.path.basename(path)
        if not re.fullmatch(r"page_[0-9]+\.json", name):
            continue
        if checkpoint := parse_picture_checkpoint(UniversalFileHandler.read_bytes(path, strict=True), name):
            checkpoints[name] = checkpoint
    return checkpoints


def has_slide_description(path: str) -> bool:
    """Keep a duplicate page when its description matches the current image and prompt."""
    images, filename = os.path.split(path)
    folder = os.path.dirname(images)
    note = note_folder(folder)
    name = os.path.splitext(filename)[0] + ".json"
    paths = [os.path.join(images, name)]
    if folder != note:
        paths.append(os.path.join(note, DRAFT_DIR, "slides_img", name))

    def accept(contents: list[str]) -> bool | None:
        page = parse_picture_checkpoint(contents[0], name)
        if page and page.get("input_sha256") == picture_input_sha256(file_sha256(path)):
            return True
        return None

    return any(UniversalFileHandler.load_checkpoint((candidate,), accept) for candidate in paths)


def _matching_pages(images: str, checkpoints: dict[str, dict], heads: list[Artifact]) -> dict[int, dict]:
    recorded = {head.key: (head.content_ref or {}).get("sha256") for head in heads}
    matches = {}
    for name, checkpoint in checkpoints.items():
        stem = name.removesuffix(".json")
        info = UniversalFileHandler.hash_file(os.path.join(images, f"{stem}.png"))
        sha = info[0] if info else recorded.get(stem)
        if sha and checkpoint.get("input_sha256") == picture_input_sha256(sha):
            matches[int(stem.removeprefix("page_"))] = checkpoint
    return matches


def _render_input(doc: PdfDocument, index: int) -> str:
    # Match the PNG encoding used by pdf_to_images, drawing only pages with paid checkpoints.
    with closing(doc.render(index, scale=SLIDES_RENDER_DPI / 72)) as image, io.BytesIO() as png:
        image.save(png, "PNG", compress_level=1)
        return picture_input_sha256(hashlib.sha256(png.getbuffer()).hexdigest())


def _check_redraw_failures(images: str, current: dict[str, _Deck], failures: set[str]) -> None:
    if not failures:
        return
    # A retry covers the failed pages only for this ordered set of replacement PDFs.
    fingerprint = input_sha256(pdfs=[deck.sha256 for deck in current.values()], dpi=SLIDES_RENDER_DPI)
    path = os.path.join(images, "previous_decks", f"failed-{fingerprint}.json")
    raw = UniversalFileHandler.read_stored(path)
    try:
        saved = json.loads(raw) if raw else []
    except ValueError:
        logger.warning("Invalid previous slide failure record")
        saved = []
    previous = {item for item in saved if isinstance(item, str)} if isinstance(saved, list) else set()
    if failures - previous:
        if not UniversalFileHandler.write_file(path, json.dumps(sorted(previous | failures)), require_s3_sync=True):
            raise StorageWriteError("Could not save slide redraw failures. Retry later.")
        raise RuntimeError(
            "Could not redraw some previous slides. Retry to reuse their descriptions. "
            "Pages that fail again will be described again and may incur charges."
        )


def _rebind(
    folder: str,
    expected: str,
    current: dict[str, _Deck],
    paths: dict[str, str],
    published: dict[str, dict],
    drafts: dict[str, dict],
) -> dict[str, dict]:
    images = os.path.join(folder, "slides_img")
    heads = get_artifact_store().list_heads(workspace_for_task_folder(folder), kind="slides.pages")
    matches = _matching_pages(images, published, heads) | _matching_pages(images, drafts, heads)
    if not matches:
        return {}
    decks = _manifest(images, expected) or _recover_decks(folder, expected, current, paths, heads)
    if not decks:
        logger.warning("Could not verify previous slide deck order")
        return {}
    updates = {}
    offset = 0
    failures: set[str] = set()
    last = max(matches)
    for deck in decks:
        if offset >= last:
            break
        pages = deck.pages
        data = _previous_bytes(folder, deck.sha256, paths)
        if data is not None:
            try:
                with open_pdf(data) as doc:
                    pages = doc.page_count
                    for index in range(pages):
                        number = offset + index + 1
                        if number not in matches:
                            continue
                        try:
                            key = _render_input(doc, index)
                        except PdfError:
                            failures.add(f"{deck.sha256}:{index + 1}")
                            logger.warning("Could not render previous slide %s", number, exc_info=True)
                            continue
                        updates[f"page_{number:03d}.json"] = {**matches[number], "input_sha256": key}
            except PdfError:
                failures.update(
                    f"{deck.sha256}:{number - offset}"
                    for number in matches
                    if number > offset and (not pages or number <= offset + pages)
                )
                logger.warning("Could not open previous slide deck", exc_info=True)
        if not pages:
            logger.warning("Slide deck page count unavailable, stopping description reuse at page %s", offset)
            break
        offset += pages
    _check_redraw_failures(images, current, failures)
    return updates


def _write(images: str, checkpoints: dict[str, dict]) -> None:
    UniversalFileHandler.write_checkpoints(
        {
            os.path.join(images, name): json.dumps(page, ensure_ascii=False, indent=2)
            for name, page in checkpoints.items()
        }
    )


def carry_slide_descriptions(
    folder: str, files: list[str], *, staging_path: str | None = None, stale: bool = False
) -> None:
    """Seed stepwise staging or update matching descriptions before an in-place page swap."""
    images = os.path.join(folder, "slides_img")
    marker = _marker(images)
    rebind = bool(marker) and marker.get("renderer") != RENDERER
    if not rebind and (staging_path is None or not marker and not stale):
        return
    hashes = [file_sha256(path) for path in files] if rebind or not stale else []
    changed = stale or not _matches(marker["input_sha256"], hashes)
    if staging_path and rebind and not changed:
        changed = bool(_manifest(images, marker["input_sha256"]))
    drafts = _read_checkpoints(os.path.join(folder, DRAFT_DIR, "slides_img")) if staging_path and rebind else {}
    published = _read_checkpoints(images) if changed or not staging_path else {}
    updates = {}
    if rebind and (published or drafts):
        paths = dict(zip(hashes, files, strict=True))
        current = {os.path.basename(path): _Deck(sha, 0) for sha, path in zip(hashes, files, strict=True)}
        updates = _rebind(folder, marker["input_sha256"], current, paths, published, drafts)
    _write(os.path.join(staging_path or folder, "slides_img"), published | updates if staging_path else updates)


# The page checkpoint combines the image and prompt into one hash. For an unavailable
# original image, allow chronology only with the prompt shipped by that renderer.
_LEGACY_PROMPT_INPUT = "2b80a24ab1744f921c4c7bb1da35569a570d1dead0cc63ef7c1e50c29f2cfdd7"


def _modified_at(path: str) -> float | None:
    info = UniversalFileHandler.get_file_info(path, strict=True)
    return info.get("modified_at") if info else None


def _replacement_drafts(folder: str, files: list[str], input_sha: str) -> dict[str, dict]:
    """Identify drafts written after the last change to the ordered slide sources."""
    note = note_folder(folder)
    if note == folder or picture_input_sha256("") != _LEGACY_PROMPT_INPUT:
        return {}
    images = os.path.join(note, "slides_img")
    marker = _marker(images)
    if not marker or marker.get("renderer") or marker["input_sha256"] == input_sha:
        return {}
    directory = os.path.join(note, DRAFT_DIR, "slides_img")
    drafts = _read_checkpoints(directory)
    if not drafts:
        return {}

    from app.notes.source_materials import SOURCE_CHANGE_FILE

    names = [os.path.basename(path) for path in files]
    entries = source_materials_state.read_state(note) or []
    # The change notification clears at run start. The material list also retains deleted
    # decks, so a single remaining PDF can still have a different global page offset.
    if names != [entry.relative_path for entry in entries if entry.role == "slides"]:
        return {}
    workspace = workspace_for_task_folder(note)
    store = get_artifact_store()
    sources = {head.key: head for head in store.list_heads(workspace, kind="source.slides")}
    latest = max(
        _modified_at(os.path.join(note, SOURCE_CHANGE_FILE)) or 0,
        _modified_at(os.path.join(note, source_materials_state.SOURCE_MATERIALS_FILE)) or 0,
    )
    hashes = []
    for name in names:
        source = sources.get(name)
        modified = _modified_at(os.path.join(note, name))
        if not source or modified is None:
            return {}
        latest = max(latest, modified, source.created_at.replace(tzinfo=UTC).timestamp())
        hashes.append((source.content_ref or {}).get("sha256") or file_sha256(os.path.join(note, name)))
    if not _matches(input_sha, hashes):
        return {}

    # Drafts verified against a published image follow that image when a page moves.
    previous = {
        f"page_{number:03d}.json"
        for number in _matching_pages(images, drafts, store.list_heads(workspace, kind="slides.pages"))
    }
    return {
        name: page
        for name, page in drafts.items()
        if name not in previous
        and re.fullmatch(r"[0-9a-f]{64}", str(page.get("input_sha256")))
        and page.get("detailed_markdown")
        and (_modified_at(os.path.join(directory, name)) or 0) > latest
    }


def align_slide_descriptions(folder: str, staged: list[str], files: list[str], input_sha: str) -> None:
    """Deleting or inserting slides can move a paid image to another page number."""
    images = os.path.join(folder, "slides_img")
    checkpoints = _read_checkpoints(images)
    by_input = {
        page["input_sha256"]: page for page in checkpoints.values() if isinstance(page.get("input_sha256"), str)
    }
    drafts = _replacement_drafts(folder, files, input_sha)
    if not by_input and not drafts:
        return
    moved = {}
    for path in staged:
        key = picture_input_sha256(file_sha256(path))
        name = os.path.basename(path).removesuffix(".png") + ".json"
        if name in drafts:
            moved[name] = {**drafts[name], "input_sha256": key}
        elif key in by_input and checkpoints.get(name, {}).get("input_sha256") != key:
            moved[name] = by_input[key]
    _write(images, moved)
