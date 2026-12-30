"""Register existing task-directory files as artifacts and migrate old task layouts.

Live processing stages call the ``record_*`` helpers to register their outputs.
Opening an old task directory calls ``ensure_task_artifacts`` once; it scans
files that predate the artifact index and registers missing artifacts with
schema_version 0 so the next read migrates their payload. Existing files stay
in place and remain readable by the current readers.
"""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime
from typing import Any

from app.kernel.artifact_schemas import current_schema_version, migrate_payload
from app.kernel.artifacts import (
    Artifact,
    BytesArtifact,
    PreparedArtifact,
    ReferenceArtifact,
    _lineage_inputs,
    artifact_ref,
    best_effort_record,
    get_artifact_store,
    head_inputs,
    record_bytes_artifacts,
    record_json_artifact,
    record_json_artifacts,
    record_reference_artifact,
    record_reference_artifacts,
    record_text_artifact,
    resolve_op_context,
    stale_artifacts,
    workspace_for_task_folder,
)
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.pdf_manifest import source_pdf_names

logger = get_logger(__name__)

_AUDIO_VIDEO = {
    ".mp4",
    ".avi",
    ".mov",
    ".mkv",
    ".webm",
    ".flv",
    ".wmv",
    ".ts",
    ".mp3",
    ".wav",
    ".m4a",
}
_SUBTITLE = {".srt", ".vtt"}
_TRANSCRIPT_FORMATS = ("vtt", "srt", "json", "txt")
_PAPER_SIDECARS = {
    "paper_reader_metadata.json",
    "pdf_manifest.json",
    "paper_reader_translations.json",
    "paper_reader_lens_workspace.json",
    "paper_reader_translation_settings.json",
}
LINEAGE_RECIPE = "recipe"
STEPWISE_REGENERATION_KEY = "stepwise_regeneration"


def _json_body(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)


def _head_map(task_folder: str) -> dict[tuple[str, str], Artifact]:
    workspace = workspace_for_task_folder(task_folder)
    try:
        heads = get_artifact_store().list_heads(workspace)
    except Exception:
        logger.warning("Could not list artifact heads for %s", task_folder, exc_info=True)
        return {}
    return {(head.kind, head.key): head for head in heads}


def _lineage(task_folder: str, *specs: tuple[str, str]) -> dict[str, Any]:
    if not specs:
        return {"inputs": []}
    return head_inputs(task_folder, *specs)


def _mark_stepwise(lineage: Any, stepwise_regeneration: bool) -> Any:
    if not stepwise_regeneration or not isinstance(lineage, dict):
        return lineage
    return {**lineage, STEPWISE_REGENERATION_KEY: True}


def _transcript_lineage(task_folder: str, filename: str) -> dict[str, Any]:
    """A plain-text transcript is converted from a subtitle file, so it depends on that subtitle."""
    if os.path.basename(filename).lower() == "transcription.txt":
        subtitle = _lineage(task_folder, ("source.subtitle", "*"))
        if subtitle["inputs"]:
            return subtitle
    return _lineage(task_folder, ("source.recording", "*"))


def _source_media_type(filename: str) -> str:
    extension = os.path.splitext(filename)[1].lower()
    return {
        ".pdf": "application/pdf",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".mp4": "video/mp4",
        ".mov": "video/quicktime",
        ".mkv": "video/x-matroska",
        ".webm": "video/webm",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".vtt": "text/vtt; charset=utf-8",
        ".srt": "text/plain; charset=utf-8",
        ".json": "application/json; charset=utf-8",
    }.get(extension, "application/octet-stream")


def uploaded_source_reference(
    task_folder: str,
    relative: str,
    *,
    file_path: str | None = None,
) -> tuple[str | None, int | None]:
    """Stream sha256/size from an inline upload temp file, else from task storage."""
    info = None
    if file_path:
        info = UniversalFileHandler.hash_file(file_path, allow_storage=False)
    if info is None:
        info = UniversalFileHandler.hash_file(os.path.join(task_folder, relative), allow_storage=True)
    return (info[0], info[1]) if info is not None else (None, None)


def register_source_artifacts(
    task_folder: str,
    entries: list[dict[str, Any]],
    *,
    producer: str = "user",
) -> list[Artifact]:
    """Batch-register source file references in one index transaction."""
    from app.document_parsing.source_facts import pdf_info
    from app.kernel.validation import ValidationContext

    if not entries:
        return []
    context = ValidationContext(task_folder)
    references: list[ReferenceArtifact] = []
    for entry in entries:
        kind = str(entry["kind"])
        key = str(entry["key"])
        relative = str(entry.get("path") or entry.get("filename") or key)
        name = str(entry.get("filename") or os.path.basename(relative))
        metadata: dict[str, Any] = {"filename": name}
        if kind == "source.slides" and relative.lower().endswith(".pdf"):
            try:
                _, pages = pdf_info(context, relative)
            except StorageReadError:
                logger.warning("Could not measure slide pages during registration", exc_info=True)
            else:
                if pages is not None:
                    metadata["pages"] = pages
        references.append(
            ReferenceArtifact(
                kind=kind,
                key=key,
                path=relative,
                media_type=entry.get("media_type") or _source_media_type(name),
                size=entry.get("size"),
                sha256=entry.get("sha256"),
                schema_version=1,
                producer=entry.get("producer") or producer,
                input_lineage=entry.get("input_lineage"),
                params_hash=entry.get("params_hash"),
                metadata=metadata,
            )
        )
    return record_reference_artifacts(task_folder, references)

def _record_json_if_changed(
    task_folder: str,
    kind: str,
    key: str,
    payload: Any,
    *,
    schema_version: int | None = None,
    normalize: bool = True,
    force_new: bool = False,
    **kwargs: Any,
) -> Artifact:
    target_version = schema_version if schema_version is not None else current_schema_version(kind)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, kind, key)
    body = _json_body(payload)
    sha = hashlib.sha256(body.encode("utf-8")).hexdigest()
    if (
        not force_new
        and head is not None
        and head.schema_version >= target_version
        and (head.content_ref or {}).get("sha256") == sha
        and (kind, key) not in stale_artifacts(task_folder, kind)
    ):
        return head
    return record_json_artifact(
        task_folder,
        kind,
        key,
        payload,
        schema_version=schema_version,
        normalize=normalize,
        **kwargs,
    )


def record_slide_pages(
    task_folder: str,
    *,
    producer: str = "recipe:slides",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    group_id: str | None = None,
    stepwise_regeneration: bool = False,
) -> list[Artifact]:
    """Register rendered slide page images in one batch, skipping unchanged heads."""
    image_folder = os.path.join(task_folder, "slides_img")
    lineage = _mark_stepwise(
        input_lineage if input_lineage is not None else _lineage(task_folder, ("source.slides", "*")),
        stepwise_regeneration,
    )
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    heads = {head.key: head for head in store.list_heads(workspace, kind="slides.pages")}
    artifacts: list[Artifact | None] = []
    changed_positions: list[int] = []
    changed_entries: list[BytesArtifact] = []
    stale: set[tuple[str, str]] | None = None
    for path in sorted(UniversalFileHandler.list_files(image_folder, "page_*")):
        extension = os.path.splitext(path)[1].lower()
        if extension not in {".png", ".jpg", ".jpeg"}:
            continue
        stem = os.path.splitext(os.path.basename(path))[0]
        data = UniversalFileHandler.read_bytes(path, local_first=True)
        if data is None:
            continue
        sha = hashlib.sha256(data).hexdigest()
        head = heads.get(stem)
        if head is not None and (head.content_ref or {}).get("sha256") == sha:
            if stale is None:
                stale = stale_artifacts(task_folder, "slides.pages")
            if ("slides.pages", stem) not in stale:
                artifacts.append(head)
                continue
        artifacts.append(None)
        changed_positions.append(len(artifacts) - 1)
        changed_entries.append(
            BytesArtifact(
                kind="slides.pages",
                key=stem,
                data=data,
                media_type="image/png" if extension == ".png" else "image/jpeg",
                schema_version=1,
                producer=producer,
                input_lineage=lineage,
                metadata={"file": os.path.relpath(path, task_folder).replace(os.sep, "/")},
            )
        )
    if changed_entries:
        written = record_bytes_artifacts(task_folder, changed_entries, group_id=group_id)
        for position, artifact in zip(changed_positions, written, strict=True):
            artifacts[position] = artifact
    return [artifact for artifact in artifacts if artifact is not None]


def record_recording_duration(task_folder: str, media_path: str) -> None:
    """Preserve the measured duration before the worker releases its local recording."""
    from app.document_parsing.source_facts import probe_duration, stored_duration, valid_duration

    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, "source.recording", os.path.basename(media_path))
    if head is None or stored_duration(head) is not None:
        return
    ref = head.content_ref or {}
    if ref.get("type") != "reference":
        return
    duration = valid_duration(probe_duration(media_path))
    if duration is None:
        return
    lineage = head.input_lineage
    # Existing consumers of a presigned upload may know its identity only by version.
    if not ref.get("sha256") and lineage is None and any(
        isinstance(item, dict) and item.get("artifact_id") == head.id
        for consumer in store.list_heads(workspace)
        for item in _lineage_inputs(consumer.input_lineage)
    ):
        lineage = {"migration": "recording.duration", "inputs": [artifact_ref(head)]}
    record_reference_artifact(
        task_folder,
        head.kind,
        head.key,
        ref["path"],
        media_type=ref["media_type"],
        size=ref.get("size"),
        sha256=ref.get("sha256"),
        schema_version=head.schema_version,
        producer=head.producer,
        input_lineage=lineage,
        params_hash=head.params_hash,
        metadata={**(ref.get("metadata") or {}), "duration_sec": duration},
    )


def record_recording_audio(
    task_folder: str,
    audio_path: str,
    *,
    producer: str = "recipe:recording",
    input_lineage: dict[str, Any] | list[Any] | None = None,
) -> Artifact:
    """Register extracted audio as a reference to its task file, reusing an unchanged head."""
    name = os.path.basename(audio_path)
    relative = os.path.relpath(audio_path, task_folder).replace(os.sep, "/")
    info = UniversalFileHandler.hash_file(audio_path, allow_storage=True)
    if info is None:
        raise StorageReadError(f"Could not read {name} for audio registration")
    sha256, size = info
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("source.recording", "*"))
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, "recording.audio", name)
    content_ref = (head.content_ref or {}) if head is not None else {}
    if (
        head is not None
        and head.schema_version >= current_schema_version("recording.audio")
        and head.input_lineage == input_lineage
        and content_ref.get("type") == "reference"
        and content_ref.get("path") == relative
        and content_ref.get("sha256") == sha256
        and content_ref.get("size") == size
    ):
        return head
    from app.document_parsing.source_facts import probe_duration, valid_duration

    metadata: dict[str, Any] = {"filename": name}
    duration = valid_duration(probe_duration(audio_path))
    if duration is not None:
        metadata["duration_sec"] = duration
    return record_reference_artifact(
        task_folder,
        "recording.audio",
        name,
        relative,
        media_type=_source_media_type(name),
        size=size,
        sha256=sha256,
        schema_version=current_schema_version("recording.audio"),
        producer=producer,
        input_lineage=input_lineage,
        metadata=metadata,
    )


def record_frame_files(
    task_folder: str,
    frame_paths: list[str],
    *,
    selected_names: list[str] | set[str] | None = None,
    producer: str = "recipe:recording",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    group_id: str | None = None,
    stepwise_regeneration: bool = False,
) -> list[Artifact]:
    """Register frame binaries; selected frames are heads and unselected frames are non-head."""
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("source.recording", "*"))
    input_lineage = _mark_stepwise(input_lineage, stepwise_regeneration)
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    heads = {head.key: head for head in store.list_heads(workspace, kind="recording.frame")}
    selected = None if selected_names is None else {os.path.basename(name) for name in selected_names}
    artifacts: list[Artifact | None] = []
    changed_positions: list[int] = []
    changed_entries: list[BytesArtifact] = []
    stale: set[tuple[str, str]] | None = None
    for path in sorted(frame_paths):
        data = UniversalFileHandler.read_bytes(path, local_first=True)
        if data is None:
            continue
        name = os.path.basename(path)
        sha = hashlib.sha256(data).hexdigest()
        is_selected = selected is None or name in selected
        if is_selected:
            head = heads.get(name)
            if head is not None and (head.content_ref or {}).get("sha256") == sha:
                if stale is None:
                    stale = stale_artifacts(task_folder, "recording.frame")
                if ("recording.frame", name) not in stale:
                    artifacts.append(head)
                    continue
        else:
            history = store.history(workspace, "recording.frame", name)
            latest = history[-1] if history else None
            if latest is not None and latest.status == "superseded" and (latest.content_ref or {}).get("sha256") == sha:
                artifacts.append(latest)
                continue
        artifacts.append(None)
        changed_positions.append(len(artifacts) - 1)
        changed_entries.append(
            BytesArtifact(
                kind="recording.frame",
                key=name,
                data=data,
                media_type="image/png" if name.lower().endswith(".png") else "image/jpeg",
                schema_version=1,
                status="accepted" if is_selected else "superseded",
                producer=producer,
                input_lineage=input_lineage,
                metadata={"file": os.path.relpath(path, task_folder).replace(os.sep, "/")},
            )
        )
    if changed_entries:
        written = record_bytes_artifacts(task_folder, changed_entries, group_id=group_id)
        for position, artifact in zip(changed_positions, written, strict=True):
            artifacts[position] = artifact
    return [artifact for artifact in artifacts if artifact is not None]


def _append_lineage_input(lineage: Any, ref: dict[str, Any]) -> Any:
    if isinstance(lineage, dict):
        inputs = lineage.get("inputs")
        current = list(inputs) if isinstance(inputs, list) else []
        return {**lineage, "inputs": [*current, ref]}
    if isinstance(lineage, list):
        return [*lineage, ref]
    return {"inputs": [ref]}


def record_frame_lists(
    task_folder: str,
    all_frames: list[str] | None = None,
    selected_frames: list[str] | None = None,
    *,
    producer: str = "recipe:recording",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    params_hash: str | None = None,
    group_id: str | None = None,
    stepwise_regeneration: bool = False,
) -> tuple[Artifact | None, Artifact | None]:
    """Register the all and selected frame lists that are provided, in one batch when changed.

    The selected list depends on the content hash of the all list, so a changed frame
    extraction makes the earlier selected list stale.
    """
    if all_frames is None and selected_frames is None:
        return None, None
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("source.recording", "*"))
    input_lineage = _mark_stepwise(input_lineage, stepwise_regeneration)
    payloads: dict[str, dict[str, list[str]]] = {}
    if all_frames is not None:
        payloads["all"] = {"frames": [os.path.basename(name) for name in all_frames]}
    if selected_frames is not None:
        payloads["selected"] = {"frames": [os.path.basename(name) for name in selected_frames]}
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    heads = {head.key: head for head in store.list_heads(workspace, kind="recording.frames")}
    all_sha: str | None = None
    if "all" in payloads:
        all_sha = hashlib.sha256(_json_body(payloads["all"]).encode("utf-8")).hexdigest()
    elif selected_frames is not None:
        all_head = heads.get("all")
        all_sha = (all_head.content_ref or {}).get("sha256") if all_head is not None else None
    lineages: dict[str, Any] = {"all": input_lineage}
    if "selected" in payloads:
        lineages["selected"] = (
            _append_lineage_input(
                input_lineage,
                {"kind": "recording.frames", "key": "all", "sha256": all_sha},
            )
            if all_sha
            else input_lineage
        )
    result: dict[str, Artifact] = {}
    to_write: list[str] = []
    stale: set[tuple[str, str]] | None = None
    for key, payload in payloads.items():
        sha = hashlib.sha256(_json_body(payload).encode("utf-8")).hexdigest()
        head = heads.get(key)
        if (
            head is not None
            and head.schema_version >= current_schema_version("recording.frames")
            and (head.content_ref or {}).get("sha256") == sha
        ):
            if stale is None:
                stale = stale_artifacts(task_folder, "recording.frames")
            if ("recording.frames", key) not in stale:
                result[key] = head
                continue
        to_write.append(key)
    if to_write:
        written = record_json_artifacts(
            task_folder,
            [("recording.frames", key, payloads[key], lineages[key]) for key in to_write],
            producer=producer,
            params_hash=params_hash,
            group_id=group_id,
        )
        for key, artifact in zip(to_write, written, strict=True):
            result[key] = artifact
    return result.get("all"), result.get("selected")


def retire_artifact_head(
    task_folder: str,
    kind: str,
    key: str,
    *,
    producer: str,
    group_id: str | None = None,
    stepwise_regeneration: bool = False,
) -> Artifact | None:
    """Mark one current head as superseded and remove its head inside a write group."""
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, kind, key)
    if head is None:
        return None
    prepared = PreparedArtifact(
        kind=kind,
        key=key,
        content_ref=dict(head.content_ref or {}),
        reused_from=head.id,
        schema_version=head.schema_version,
        status="superseded",
        validation_report=head.validation_report,
        producer=producer,
        input_lineage={
            "inputs": [artifact_ref(head)],
            "retired": True,
            **({STEPWISE_REGENERATION_KEY: True} if stepwise_regeneration else {}),
        },
        params_hash=head.params_hash,
    )
    op = resolve_op_context(
        producer=producer,
        writer_type=None,
        writer_id=None,
        run_id=None,
        group_id=group_id,
    )
    written = store._write_prepared_batch(workspace, [prepared], op=op)[0]
    store.supersede_head(workspace, kind, key)
    return written


def record_paper_layout(
    task_folder: str,
    key: str,
    payload: Any,
    *,
    producer: str = "user",
    input_lineage: dict[str, Any] | list[Any] | None = None,
) -> Artifact:
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("source.paper_json", key), ("source.paper", "*"))
    return _record_json_if_changed(
        task_folder,
        "paper.layout",
        key,
        payload,
        producer=producer,
        input_lineage=input_lineage,
    )


def record_paper_translation(
    task_folder: str,
    store: dict[str, Any],
    *,
    key: str = "translations",
    producer: str = "user",
    input_lineage: dict[str, Any] | list[Any] | None = None,
) -> Artifact:
    if input_lineage is None:
        inputs = []
        for (kind, _artifact_key), head in _head_map(task_folder).items():
            if kind == "paper.layout" or kind == "source.paper":
                inputs.append(artifact_ref(head))
        input_lineage = {"inputs": inputs}
    return _record_json_if_changed(
        task_folder,
        "paper.translation",
        key,
        store,
        producer=producer,
        input_lineage=input_lineage,
    )


def record_note_final(
    task_folder: str,
    content: str,
    *,
    file_name: str,
    producer: str = "user",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    params_hash: str | None = None,
    force_new: bool = False,
    created_at: datetime | None = None,
    writer_type: str | None = None,
    writer_id: str | None = None,
    run_id: str | None = None,
    group_id: str | None = None,
    acceptance: dict[str, Any] | None = None,
    status: str = "accepted",
) -> Artifact:
    """Register a note body save as a ``note.final`` artifact version.

    ``status="superseded"`` stores the body in version history while the current head stays and
    marks the stored report ``kept_aside`` because the body was never the current note.
    """
    if input_lineage is None:
        source = producer.split(":", 1)[1] if producer.startswith("user:") else None
        head = None
        if source != "generate":
            head = get_artifact_store().head(workspace_for_task_folder(task_folder), "note.final", "note")
        if head is not None and head.input_lineage is not None:
            input_lineage = head.input_lineage
        elif source == "generate":
            input_lineage = _lineage(task_folder, ("note.chapter", "*"))
            if not input_lineage["inputs"]:
                input_lineage = _lineage(task_folder, ("note.outline", "outline"))
            if not input_lineage["inputs"]:
                input_lineage = _lineage(
                    task_folder,
                    ("slides.page_analysis", "*"),
                    ("recording.page_analysis", "*"),
                    ("recording.transcript", "*"),
                )
        else:
            input_lineage = _lineage(task_folder, ("note.chapter", "*"))
            if not input_lineage["inputs"]:
                input_lineage = _lineage(task_folder, ("note.outline", "outline"))
    media_type = "text/html; charset=utf-8" if file_name.lower().endswith(".html") else "text/markdown; charset=utf-8"
    writer_kwargs = {
        "writer_type": writer_type,
        "writer_id": writer_id,
        "run_id": run_id,
        "group_id": group_id,
    }
    validation_report: dict[str, Any] = {"file_name": file_name}
    if acceptance is not None:
        validation_report["acceptance"] = acceptance
    if status == "superseded":
        validation_report["kept_aside"] = True
    if force_new or status != "accepted":
        return record_text_artifact(
            task_folder,
            "note.final",
            "note",
            content,
            media_type=media_type,
            status=status,
            producer=producer,
            input_lineage=input_lineage,
            params_hash=params_hash,
            validation_report=validation_report,
            created_at=created_at,
            **writer_kwargs,
        )
    return _record_text_if_changed(
        task_folder,
        "note.final",
        "note",
        content,
        media_type=media_type,
        producer=producer,
        input_lineage=input_lineage,
        params_hash=params_hash,
        validation_report=validation_report,
        created_at=created_at,
    )


def _record_text_if_changed(
    task_folder: str,
    kind: str,
    key: str,
    content: str,
    *,
    media_type: str,
    producer: str | None = None,
    input_lineage: dict[str, Any] | list[Any] | None = None,
    params_hash: str | None = None,
    validation_report: dict[str, Any] | None = None,
    created_at: datetime | None = None,
    group_id: str | None = None,
) -> Artifact:
    workspace = workspace_for_task_folder(task_folder)
    store = get_artifact_store()
    head = store.head(workspace, kind, key)
    sha = hashlib.sha256(content.encode("utf-8")).hexdigest()
    if (
        head is not None
        and (head.content_ref or {}).get("sha256") == sha
        and (kind, key) not in stale_artifacts(task_folder, kind)
    ):
        return head
    return record_text_artifact(
        task_folder,
        kind,
        key,
        content,
        media_type=media_type,
        producer=producer,
        input_lineage=input_lineage,
        params_hash=params_hash,
        validation_report=validation_report,
        created_at=created_at,
        group_id=group_id,
    )


def _register_legacy_json(
    task_folder: str,
    heads: set[tuple[str, str]],
    kind: str,
    key: str,
    path: str,
    *,
    producer: str,
    input_lineage: dict[str, Any] | list[Any] | None = None,
    schema_version: int = 0,
) -> Artifact | None:
    if (kind, key) in heads:
        return None
    raw = UniversalFileHandler.read_file(path)
    if raw is None:
        return None
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        logger.warning("Skipping malformed legacy JSON artifact %s", path)
        return None
    try:
        artifact = record_json_artifact(
            task_folder,
            kind,
            key,
            payload,
            schema_version=schema_version,
            normalize=False,
            producer=producer,
            input_lineage=input_lineage,
        )
    except Exception:
        logger.warning("Could not register legacy JSON artifact %s", path, exc_info=True)
        return None
    heads.add((kind, key))
    return artifact


def _register_legacy_text(
    task_folder: str,
    heads: set[tuple[str, str]],
    kind: str,
    key: str,
    path: str,
    *,
    producer: str,
    media_type: str,
    schema_version: int = 1,
    input_lineage: dict[str, Any] | list[Any] | None = None,
    validation_report: dict[str, Any] | None = None,
) -> Artifact | None:
    if (kind, key) in heads:
        return None
    content = UniversalFileHandler.read_file(path)
    if content is None:
        return None
    try:
        artifact = record_text_artifact(
            task_folder,
            kind,
            key,
            content,
            media_type=media_type,
            schema_version=schema_version,
            producer=producer,
            input_lineage=input_lineage,
            validation_report=validation_report,
        )
    except Exception:
        logger.warning("Could not register legacy text artifact %s", path, exc_info=True)
        return None
    heads.add((kind, key))
    return artifact


def ensure_task_artifacts(task_folder: str, *, producer: str = "legacy") -> dict[str, int]:
    """Register missing artifacts for every known output of a legacy task directory.

    A workspace that already has a `source.*` head is a live task or an already-registered legacy
    task, so the directory scan is skipped. PDF hash copies recorded in `pdf_manifest.json` are
    derived artifacts, so they stay out of `source.*` heads. Existing files stay untouched
    and readable. Newly registered structured rows use schema_version 0 for the legacy formats so
    the next read migrates them to the current schema; source files are registered as references
    to their original workspace keys.
    """
    from app.kernel.pending_outputs import _pending_keys

    heads = set(_head_map(task_folder))
    if any(kind.startswith("source.") for kind, _key in heads):
        return {}
    try:
        listing = UniversalFileHandler.list_tree(task_folder)
    except Exception:
        return {}
    heads.update(_pending_keys(listing))
    names = list(listing)
    if not names:
        return {}
    counts: dict[str, int] = {}

    def bump(key: str, amount: int = 1) -> None:
        counts[key] = counts.get(key, 0) + amount

    def abs_path(relative: str) -> str:
        return os.path.join(task_folder, relative.replace("/", os.sep))

    root_names = [name for name in names if "/" not in name]
    paper_dir = "paper_reader_metadata.json" in root_names
    _, manifest_hash_copies, _ = source_pdf_names(task_folder, root_names)

    source_specs: list[tuple[str, str]] = []
    paper_layouts: list[str] = []
    note_file: str | None = None
    for name in sorted(root_names):
        extension = os.path.splitext(name)[1].lower()
        lower = name.lower()
        if lower.endswith((".md", ".html")) and lower != "note_with_images.md":
            if not paper_dir and note_file is None:
                note_file = name
        elif extension == ".pdf":
            if lower in manifest_hash_copies:
                continue
            source_specs.append(("source.paper" if paper_dir else "source.slides", name))
        elif extension in _AUDIO_VIDEO:
            source_specs.append(("source.recording", name))
        elif extension in _SUBTITLE and not lower.startswith("transcription."):
            source_specs.append(("source.subtitle", name))
        elif lower == "paper_reader_translations.json":
            artifact = _register_legacy_json(
                task_folder, heads, "paper.translation", "translations", abs_path(name), producer=producer
            )
            if artifact is not None:
                bump("paper.translation")
        elif paper_dir and extension == ".json" and lower not in _PAPER_SIDECARS:
            source_specs.append(("source.paper_json", name))
            paper_layouts.append(name)

    source_entries: list[dict[str, Any]] = []
    for kind, name in source_specs:
        if (kind, name) in heads:
            continue
        info = UniversalFileHandler.hash_file(abs_path(name), allow_storage=True)
        source_entries.append(
            {
                "kind": kind,
                "key": name,
                "path": name,
                "filename": name,
                "size": info[1] if info is not None else None,
                "sha256": info[0] if info is not None else None,
            }
        )
    if source_entries:
        registered = best_effort_record(
            "source",
            lambda: register_source_artifacts(task_folder, source_entries, producer=producer),
            task_folder=task_folder,
        )
        if registered:
            for artifact in registered:
                heads.add((artifact.kind, artifact.key))
                bump(artifact.kind)

    if note_file is not None and ("note.final", "note") not in heads:
        extension = os.path.splitext(note_file)[1].lower()
        artifact = _register_legacy_text(
            task_folder,
            heads,
            "note.final",
            "note",
            abs_path(note_file),
            producer=producer,
            media_type="text/html; charset=utf-8" if extension == ".html" else "text/markdown; charset=utf-8",
            schema_version=1,
            validation_report={"file_name": note_file},
        )
        if artifact is not None:
            bump("note.final")

    if paper_layouts:
        layout_lineage = _lineage(
            task_folder,
            ("source.paper", "*"),
            *[("source.paper_json", layout) for layout in paper_layouts],
        )
        for name in paper_layouts:
            artifact = _register_legacy_json(
                task_folder,
                heads,
                "paper.layout",
                name,
                abs_path(name),
                producer=producer,
                input_lineage=layout_lineage,
            )
            if artifact is not None:
                bump("paper.layout")

    # Slides pages and page analyses.
    slide_pages = sorted(
        name
        for name in names
        if name.startswith("slides_img/")
        and name.count("/") == 1
        and os.path.splitext(name)[1].lower() in {".png", ".jpg", ".jpeg"}
    )
    slide_page_entries: list[tuple[str, str, BytesArtifact]] = []
    source_slide_lineage = _lineage(task_folder, ("source.slides", "*"))
    for name in slide_pages:
        stem = os.path.splitext(os.path.basename(name))[0]
        if ("slides.pages", stem) in heads:
            continue
        data = UniversalFileHandler.read_bytes(abs_path(name), local_first=True)
        if data is None:
            continue
        extension = os.path.splitext(name)[1].lower()
        slide_page_entries.append(
            (
                stem,
                name,
                BytesArtifact(
                    kind="slides.pages",
                    key=stem,
                    data=data,
                    media_type="image/png" if extension == ".png" else "image/jpeg",
                    schema_version=1,
                    producer=producer,
                    input_lineage=source_slide_lineage,
                    metadata={"file": name},
                ),
            )
        )
    if slide_page_entries:
        written = best_effort_record(
            "slides.pages",
            lambda: record_bytes_artifacts(task_folder, [entry for _, _, entry in slide_page_entries]),
            task_folder=task_folder,
        )
        if written:
            for artifact in written:
                heads.add((artifact.kind, artifact.key))
                bump(artifact.kind)
    for name in sorted(n for n in names if n == "slides_img/all_pages.json"):
        artifact = _register_legacy_json(
            task_folder,
            heads,
            "slides.page_analysis",
            "all_pages",
            abs_path(name),
            producer=producer,
            input_lineage=_lineage(task_folder, ("slides.pages", "*"), ("source.slides", "*")),
        )
        if artifact is not None:
            bump("slides.page_analysis")

    # Recording frames and frame analyses.
    frame_images = sorted(
        name
        for name in names
        if name.startswith("frames/")
        and name.count("/") == 1
        and os.path.splitext(name)[1].lower() in {".jpg", ".jpeg", ".png"}
        and os.path.basename(name).startswith("frame_")
    )
    frame_entries: list[tuple[str, BytesArtifact]] = []
    source_recording_lineage = _lineage(task_folder, ("source.recording", "*"))
    for name in frame_images:
        frame_name = os.path.basename(name)
        if ("recording.frame", frame_name) in heads:
            continue
        data = UniversalFileHandler.read_bytes(abs_path(name), local_first=True)
        if data is None:
            continue
        frame_entries.append(
            (
                frame_name,
                BytesArtifact(
                    kind="recording.frame",
                    key=frame_name,
                    data=data,
                    media_type="image/png" if frame_name.lower().endswith(".png") else "image/jpeg",
                    schema_version=1,
                    producer=producer,
                    input_lineage=source_recording_lineage,
                    metadata={"file": name},
                ),
            )
        )
    if frame_entries:
        written = best_effort_record(
            "recording.frame",
            lambda: record_bytes_artifacts(task_folder, [entry for _, entry in frame_entries]),
            task_folder=task_folder,
        )
        if written:
            for artifact in written:
                heads.add((artifact.kind, artifact.key))
                bump(artifact.kind)
    for name in sorted(n for n in names if n == "frames/all_pages.json"):
        artifact = _register_legacy_json(
            task_folder,
            heads,
            "recording.page_analysis",
            "all_pages",
            abs_path(name),
            producer=producer,
            input_lineage=_lineage(task_folder, ("recording.frame", "*"), ("source.recording", "*")),
        )
        if artifact is not None:
            bump("recording.page_analysis")
    frame_names = [os.path.basename(name) for name in frame_images]
    missing_lists = [
        key for key in ("all", "selected") if frame_names and ("recording.frames", key) not in heads
    ]
    if missing_lists:
        frame_lineage = _lineage(task_folder, ("recording.frame", "*"), ("source.recording", "*"))
        written = best_effort_record(
            "recording.frames",
            lambda: record_json_artifacts(
                task_folder,
                [("recording.frames", key, {"frames": frame_names}) for key in missing_lists],
                producer=producer,
                input_lineage=frame_lineage,
            ),
            task_folder=task_folder,
        )
        if written:
            for artifact in written:
                heads.add((artifact.kind, artifact.key))
                bump(artifact.kind)

    # Keep the raw text inside the envelope so JSON whitespace survives schema migration and deduplication.
    if ("recording.transcript", "transcript") not in heads:
        for extension in _TRANSCRIPT_FORMATS:
            name = f"transcription.{extension}"
            if name not in root_names:
                continue
            content = UniversalFileHandler.read_current_file(abs_path(name))
            if content is not None:
                artifact = record_json_artifact(
                    task_folder,
                    "recording.transcript",
                    "transcript",
                    {"format": extension, "content": content},
                    producer=producer,
                    schema_version=0,
                    input_lineage=_transcript_lineage(task_folder, name),
                )
                heads.add((artifact.kind, artifact.key))
                bump("recording.transcript")
            break

    # note_parts outputs and persisted drafts/repair states.
    chapter_lineage: dict[str, Any] | None = None
    for name in sorted(names):
        if not name.startswith("note_parts/"):
            continue
        relative = name[len("note_parts/") :]
        if relative == "source_index.json":
            artifact = _register_legacy_json(
                task_folder, heads, "note.source_index", "source_index", abs_path(name), producer=producer
            )
            if artifact is not None:
                bump("note.source_index")
        elif relative == "outline.json":
            artifact = _register_legacy_json(
                task_folder, heads, "note.outline", "outline", abs_path(name), producer=producer
            )
            if artifact is not None:
                bump("note.outline")
        elif relative.startswith("ch_") and relative.endswith(".md") and relative.count("/") == 0:
            if chapter_lineage is None:
                chapter_lineage = _lineage(task_folder, ("note.outline", "outline"))
            stem = os.path.splitext(relative)[0]
            artifact = _register_legacy_text(
                task_folder,
                heads,
                "note.chapter",
                stem,
                abs_path(name),
                producer=producer,
                media_type="text/markdown; charset=utf-8",
                input_lineage=chapter_lineage,
            )
            if artifact is not None:
                bump("note.chapter")
        elif relative.startswith("drafts/") and relative.endswith(".md"):
            draft_relative = relative[len("drafts/") :]
            if draft_relative.endswith("/draft.md"):
                key = draft_relative[: -len("/draft.md")]
            else:
                key = os.path.splitext(draft_relative)[0]
            artifact = _register_legacy_text(
                task_folder,
                heads,
                "note.chapter.draft",
                key,
                abs_path(name),
                producer=producer,
                media_type="text/markdown; charset=utf-8",
            )
            if artifact is not None:
                bump("note.chapter.draft")
        elif relative.startswith("repair/") and relative.endswith(".md"):
            key = os.path.splitext(relative[len("repair/") :])[0]
            artifact = _register_legacy_text(
                task_folder,
                heads,
                "note.repair",
                key,
                abs_path(name),
                producer=producer,
                media_type="text/markdown; charset=utf-8",
            )
            if artifact is not None:
                bump("note.repair")

    return counts

def record_chapter(
    task_folder: str,
    chapter_id: int,
    markdown: str,
    *,
    producer: str = "recipe:notegen",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    params_hash: str | None = None,
) -> Artifact:
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("note.outline", "outline"), ("note.source_index", "source_index"))
    return _record_text_if_changed(
        task_folder,
        "note.chapter",
        f"ch_{chapter_id:02d}",
        markdown,
        media_type="text/markdown; charset=utf-8",
        producer=producer,
        input_lineage=input_lineage,
        params_hash=params_hash,
    )


def record_chapter_draft(
    task_folder: str,
    chapter_id: int,
    attempt: int,
    markdown: str,
    *,
    producer: str = "recipe:notegen",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    params_hash: str | None = None,
) -> Artifact:
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("note.outline", "outline"), ("note.source_index", "source_index"))
    return record_text_artifact(
        task_folder,
        "note.chapter.draft",
        f"ch_{chapter_id:02d}/attempt_{attempt:02d}",
        markdown,
        media_type="text/markdown; charset=utf-8",
        producer=producer,
        input_lineage=input_lineage,
        params_hash=params_hash,
    )


def record_repair_state(
    task_folder: str,
    key: str,
    markdown: str,
    *,
    producer: str = "recipe:notegen",
    input_lineage: dict[str, Any] | list[Any] | None = None,
    validation_report: dict[str, Any] | None = None,
) -> Artifact:
    if input_lineage is None:
        input_lineage = _lineage(task_folder, ("note.chapter", "*"), ("note.outline", "outline"))
    return _record_text_if_changed(
        task_folder,
        "note.repair",
        key,
        markdown,
        media_type="text/markdown; charset=utf-8",
        producer=producer,
        input_lineage=input_lineage,
        validation_report=validation_report,
    )


def migrate_legacy_payload_for_test(kind: str, payload: Any) -> Any:
    return migrate_payload(kind, payload)
