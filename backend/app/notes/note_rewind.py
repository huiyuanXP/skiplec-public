"""Rewind projection hooks: materialize artifact heads into task files."""

from __future__ import annotations

import os
from collections.abc import Callable

from app.kernel.artifacts import Artifact, get_artifact_store
from app.kernel.projection_locks import workspace_owner_task, workspace_projection_lock
from app.kernel.rewind_registry import register_rewind_hook
from app.notes import note_helpers
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler, get_app_dir
from app.shared.stage_inputs import input_sha256

logger = get_logger(__name__)
_TRANSCRIPTS = {"transcription.vtt", "transcription.srt", "transcription.json", "transcription.txt"}
_ANALYSIS_FILES = {"slides.page_analysis": "slides_img/all_pages.json", "recording.page_analysis": "frames/all_pages.json"}
_TRANSLATIONS = "paper_reader_translations.json"


def _workspace_folder(workspace: str) -> str | None:
    normalized = workspace.replace("\\", "/").strip("/")
    parts = normalized.split("/")
    if len(parts) < 2 or parts[0] != "users" or any(part in {"", ".", ".."} for part in parts):
        return None
    return os.path.join(get_app_dir(""), *parts)


def _kind_projection_lock(kind: str):
    def factory(workspace: str):
        return workspace_projection_lock(kind, workspace)
    return factory


def _note_projection_lock(workspace: str):
    from app.notes import note_store

    return note_store.projection_lock(workspace)


def _translation_projection_lock(workspace: str):
    owner = workspace_owner_task(workspace)
    if owner is not None:
        from app.paper_reader.translation_service import locked_translation

        return locked_translation(owner[0], owner[1])
    return workspace_projection_lock("paper.translation", workspace)


def _write_projection(target: str, content: str, *, content_type: str) -> None:
    parent = os.path.dirname(target)
    if parent:
        os.makedirs(parent, exist_ok=True)
    written = UniversalFileHandler.write_file(
        target,
        content,
        require_s3_sync=note_helpers._use_object_storage(),
        sync_search_index=False,
        content_type=content_type,
    )
    if not written:
        raise RuntimeError(f"Could not write {target} after rewind")


def apply_note_final_rewind(workspace: str, artifact: Artifact) -> None:
    from app.notes import note_store

    note_store.apply_rewind_head_for_workspace(workspace, artifact)


def preserve_submission_files(artifact: Artifact, *, first: bool) -> Callable[[], None]:
    """Keep files that a previous head cannot reconstruct, including the editor version."""
    names = {".note_version"} if artifact.kind == "note.final" else set()
    if first:
        if artifact.kind == "note.final":
            names.add((artifact.validation_report or {})["file_name"])
        elif artifact.kind == "recording.transcript":
            from app.document_parsing.transcript_pipeline import TRANSCRIPTION_META

            names.update(_TRANSCRIPTS, {TRANSCRIPTION_META})
        elif artifact.kind in _ANALYSIS_FILES:
            names.add(_ANALYSIS_FILES[artifact.kind])
        elif artifact.kind == "paper.translation":
            names.add(_TRANSLATIONS)
    folder = _workspace_folder(artifact.workspace)
    paths = [os.path.join(folder, name) for name in names] if folder else []
    snapshot = {path: UniversalFileHandler.read_current_file(path) for path in paths}

    def restore() -> None:
        for path, previous in snapshot.items():
            if UniversalFileHandler.read_current_file(path) == previous:
                continue
            if previous is None:
                if not UniversalFileHandler.remove(path, strict=True):
                    raise StorageWriteError("Could not remove the incomplete projection")
            elif not UniversalFileHandler.write_file(
                path, previous, require_s3_sync=note_helpers._use_object_storage(), sync_search_index=False,
            ):
                raise StorageWriteError("Could not restore the previous projection")

    return restore


def _apply_page_analysis_rewind(kind: str, workspace: str, artifact: Artifact) -> None:
    folder = _workspace_folder(workspace)
    if folder is None:
        return
    content = get_artifact_store().read_text(artifact)
    if content is None:
        raise RuntimeError(f"Could not read {kind} artifact content for rewind")
    target = os.path.join(folder, _ANALYSIS_FILES[kind])
    _write_projection(target, content, content_type="application/json; charset=utf-8")


def apply_slides_page_analysis_rewind(workspace: str, artifact: Artifact) -> None:
    _apply_page_analysis_rewind("slides.page_analysis", workspace, artifact)


def apply_recording_page_analysis_rewind(workspace: str, artifact: Artifact) -> None:
    _apply_page_analysis_rewind("recording.page_analysis", workspace, artifact)


def _apply_page_text(workspace: str, artifact: Artifact) -> None:
    """Page text consumers read the artifact head directly."""


def _transcript_input(artifact: Artifact) -> str:
    # Rewinds point to a prior transcript. Only its own input can qualify for paid-stage reuse.
    while isinstance(artifact.input_lineage, dict):
        refs = artifact.input_lineage.get("inputs", [])
        if len(refs) != 1:
            break
        ref = refs[0]
        if ref.get("kind") in {"source.subtitle", "source.recording"} and ref.get("sha256"):
            return input_sha256(source=ref["sha256"])
        version = ref.get("version")
        if ref.get("kind") != artifact.kind or not isinstance(version, int) or version >= artifact.version:
            break
        previous = get_artifact_store().get(artifact.workspace, artifact.kind, artifact.key, version)
        if previous is None:
            break
        artifact = previous
    return ""


def apply_transcript_rewind(workspace: str, artifact: Artifact) -> None:
    from app.document_parsing.transcript_pipeline import _write_transcription

    folder = _workspace_folder(workspace)
    if folder is None:
        return
    transcript = get_artifact_store().read_json(artifact, migrate=False)
    if transcript is None:
        raise StorageReadError("Could not read transcript for projection")
    filename = f"transcription.{transcript['format']}"
    _write_transcription(folder, filename, transcript["content"], _transcript_input(artifact))
    # The chapter reader picks the highest-priority extension across all four formats.
    for path in UniversalFileHandler.list_files(folder, "transcription.*", strict=True):
        if os.path.basename(path).lower() in _TRANSCRIPTS - {filename} and not UniversalFileHandler.remove(path, strict=True):
            raise StorageWriteError("Could not retire the previous transcript format")


def apply_paper_layout_rewind(workspace: str, artifact: Artifact) -> None:
    folder = _workspace_folder(workspace)
    if folder is None:
        return
    content = get_artifact_store().read_text(artifact)
    if content is None:
        raise RuntimeError("Could not read paper.layout artifact content for rewind")
    normalized = artifact.key.replace("\\", "/")
    parts = normalized.split("/")
    if not normalized or normalized.startswith("/") or any(part in {"", ".", ".."} for part in parts):
        raise RuntimeError(f"Invalid paper.layout artifact key: {artifact.key!r}")
    _write_projection(os.path.join(folder, *parts), content, content_type="application/json; charset=utf-8")


def apply_paper_translation_rewind(workspace: str, artifact: Artifact) -> None:
    folder = _workspace_folder(workspace)
    if folder is None:
        return
    content = get_artifact_store().read_text(artifact)
    if content is None:
        raise RuntimeError("Could not read paper.translation artifact content for rewind")
    owner = workspace_owner_task(workspace)
    if owner is not None:
        from app.paper_reader.translation_service import rewound_document

        content = rewound_document(owner[0], owner[1], content, artifact.input_lineage)
    _write_projection(
        os.path.join(folder, _TRANSLATIONS),
        content,
        content_type="application/json; charset=utf-8",
    )


def _delegate(name: str, workspace: str, artifact: Artifact) -> None:
    globals()[name](workspace, artifact)


def register_builtin_rewind_hooks() -> None:
    from app.notes import highlight_store
    from app.paper_reader import lens_service

    register_rewind_hook(
        highlight_store.NOTE_HIGHLIGHT_TRACK.kind,
        highlight_store.apply_rewind,
        lock_factory=highlight_store.rewind_lock,
    )
    register_rewind_hook(
        "note.final", lambda ws, art: _delegate("apply_note_final_rewind", ws, art), lock_factory=_note_projection_lock
    )
    register_rewind_hook(
        "slides.page_text", _apply_page_text, lock_factory=_kind_projection_lock("slides.page_text"),
    )
    register_rewind_hook(
        "recording.transcript", apply_transcript_rewind, lock_factory=_kind_projection_lock("recording.transcript"),
    )
    register_rewind_hook(
        "slides.page_analysis",
        lambda ws, art: _delegate("apply_slides_page_analysis_rewind", ws, art),
        lock_factory=_kind_projection_lock("slides.page_analysis"),
    )
    register_rewind_hook(
        "recording.page_analysis",
        lambda ws, art: _delegate("apply_recording_page_analysis_rewind", ws, art),
        lock_factory=_kind_projection_lock("recording.page_analysis"),
    )
    register_rewind_hook(
        "paper.layout",
        lambda ws, art: _delegate("apply_paper_layout_rewind", ws, art),
        lock_factory=_kind_projection_lock("paper.layout"),
    )
    register_rewind_hook(
        lens_service.PAPER_HIGHLIGHT_TRACK.kind,
        lens_service.apply_rewind,
        lock_factory=lens_service.rewind_lock,
    )
    register_rewind_hook(
        "paper.translation",
        lambda ws, art: _delegate("apply_paper_translation_rewind", ws, art),
        lock_factory=_translation_projection_lock,
    )


register_builtin_rewind_hooks()
