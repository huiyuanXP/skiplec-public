"""Read the current source, outline and chapter artifacts for note operations."""

import hashlib
import re
from dataclasses import dataclass

from fastapi import HTTPException
from pydantic import ValidationError

from app.auth.dependencies import CurrentUser
from app.document_parsing.helpers import resolve_task_folder_or_raise
from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifact_schemas import ArtifactSchemaError, migrate_payload
from app.kernel.artifacts import (
    Artifact,
    get_artifact_store,
    input_lineage_of,
    read_json_artifact,
    workspace_for_task_folder,
)
from app.kernel.operations import conflict, not_found
from app.kernel.pending_outputs import pending_outputs, settle_outputs
from app.note_generation.chaptered.models import Outline, SourceIndex, TranscriptSegment
from app.note_generation.chaptered.render_check import load_legacy_pages
from app.note_generation.chaptered.source_index import canonical_slide_key, index_sources, page_texts, source_texts
from app.note_generation.chaptered.transcript import parse_transcript, transcript_file
from app.notes import source_materials_state, trash
from app.shared.document_ownership import is_valid_document_id, paper_document_ids
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.pdf_manifest import read_pdf_manifest


def resolve_note_folder(user: CurrentUser, task_id: str) -> str:
    """Resolve an owned note even while its first generation is pending."""
    if not is_valid_document_id(task_id):
        raise not_found("Note not found")
    try:
        trash.ensure_live_note(user.clerk_user_id, task_id)
        if task_id in paper_document_ids(user.username):
            raise not_found("Note not found")
        return resolve_task_folder_or_raise(user.username, task_id)
    except HTTPException as exc:
        if exc.status_code in (400, 404):
            raise not_found("Note not found") from exc
        raise


@dataclass(frozen=True)
class NoteSources:
    slides: dict[str, str]
    frames: dict[str, str]
    transcript: list[TranscriptSegment]
    transcript_content: str
    transcript_format: str
    aliases: dict[str, str]
    artifacts: tuple[Artifact, ...]

    def index(self, task_folder: str) -> SourceIndex:
        return index_sources(task_folder, self.slides, self.frames, self.transcript)

    @property
    def transcript_sha256(self) -> str:
        return hashlib.sha256(self.transcript_content.encode("utf-8")).hexdigest()

    @property
    def texts(self) -> dict[str, str]:
        return source_texts(self.slides, self.frames, self.aliases)

    @property
    def lineage(self) -> dict:
        return input_lineage_of(*self.artifacts)


def _ordered_slides(task_folder: str, slides: dict[str, str], aliases: dict[str, str]) -> dict[str, str]:
    """Artifact JSON sorts keys, so recover PDF reading order from the manifest."""
    manifest = read_pdf_manifest(task_folder)
    ranks = {key.strip().lower(): i for i, key in enumerate(manifest)}

    def position(key: str) -> tuple[int, int]:
        pdf, _, page = canonical_slide_key(key, aliases).rpartition("_")
        if pdf.lower() in ranks and page.isdecimal():
            return ranks[pdf.lower()], int(page)
        return len(ranks), 0

    return {key: slides[key] for key in sorted(slides, key=position)}


def _legacy_source(task_folder: str, kind: str) -> dict | None:
    if kind == "recording.transcript":
        path = transcript_file(task_folder)
        if not path:
            return None
        content = UniversalFileHandler.read_current_file(path)
        return {"content": content, "format": path.rsplit(".", 1)[-1].lower()} if content is not None else None
    pages = load_legacy_pages(task_folder, "slides_img" if kind == "slides.page_analysis" else "frames")
    return migrate_payload(kind, pages) if pages is not None else None


_SOURCE_KINDS = ("slides.page_analysis", "recording.page_analysis", "recording.transcript")


def settle_note_parts(task_folder: str) -> None:
    settle_outputs(task_folder, "note.source_index", "note.outline", "note.chapter")


def load_note_sources(task_folder: str, *, register: bool = True) -> NoteSources:
    """Read heads, using legacy files and in-memory schema migration for read-only checks."""
    if register:
        settle_outputs(task_folder, *_SOURCE_KINDS)
        ensure_task_artifacts(task_folder, producer="legacy")
    store = get_artifact_store()
    workspace = workspace_for_task_folder(task_folder)
    slides: dict[str, str] = {}
    frames: dict[str, str] = {}
    transcript: list[TranscriptSegment] = []
    transcript_content = transcript_format = ""
    artifacts = []
    found = False
    for kind in _SOURCE_KINDS:
        heads = store.list_heads(workspace, kind=kind)
        pending = {} if register else pending_outputs(task_folder, kind)
        payloads = []
        if not register and not heads and not pending and (legacy := _legacy_source(task_folder, kind)) is not None:
            payloads.append(legacy)
        for head in heads:
            if head.key in pending:
                continue
            result = read_json_artifact(task_folder, kind, head.key, migrate=register)
            if result is None or result[1] is None:
                raise StorageReadError(f"Could not read {kind}")
            artifact, payload = result
            artifacts.append(artifact)
            payloads.append(payload)
        payloads.extend(migrate_payload(kind, output.content) for output in pending.values())
        for payload in payloads:
            found = True
            if kind == "recording.transcript":
                transcript_content = payload["content"]
                transcript_format = payload["format"]
                transcript.extend(parse_transcript(transcript_content))
            elif kind == "slides.page_analysis":
                slides.update(page_texts(payload))
            else:
                frames.update(page_texts(payload))
    if not found:
        raise conflict("No note sources available, parse slides or a recording first")
    aliases = source_materials_state.pdf_hash_aliases(task_folder)
    if slides:
        slides = _ordered_slides(task_folder, slides, aliases)
    return NoteSources(
        slides=slides,
        frames=frames,
        transcript=transcript,
        transcript_content=transcript_content,
        transcript_format=transcript_format,
        aliases=aliases,
        artifacts=tuple(artifacts),
    )


def load_outline_head(task_folder: str) -> tuple[Outline, Artifact]:
    settle_note_parts(task_folder)
    message = "A valid outline is required, run note.plan_outline first"
    try:
        result = read_json_artifact(task_folder, "note.outline", "outline")
        if result is None:
            raise conflict(message)
        artifact, payload = result
        return Outline.model_validate(payload), artifact
    except (ArtifactSchemaError, ValidationError) as exc:
        raise conflict(message) from exc


def load_chapter_heads(task_folder: str) -> dict[int, tuple[str, Artifact]]:
    settle_note_parts(task_folder)
    store = get_artifact_store()
    chapters = {}
    for head in store.list_heads(workspace_for_task_folder(task_folder), kind="note.chapter"):
        if match := re.fullmatch(r"ch_([0-9]{2,})", head.key):
            markdown = store.read_text(head)
            if markdown is None:
                raise StorageReadError(f"Could not read note.chapter {head.key}")
            chapters[int(match[1])] = markdown, head
    return chapters
