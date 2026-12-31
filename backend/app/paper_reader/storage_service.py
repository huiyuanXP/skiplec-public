import hashlib
import json
import mimetypes
import os
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any, Literal

from app.kernel.artifact_legacy import ensure_task_artifacts, record_paper_layout, register_source_artifacts
from app.kernel.artifact_schemas import migrate_payload
from app.kernel.artifacts import (
    Artifact,
    artifact_ref,
    best_effort_record,
    get_artifact_store,
    input_lineage_of,
    workspace_for_task_folder,
)
from app.kernel.projection_locks import folder_projection_lock
from app.notes.export_routes import _extract_mineru_layout
from app.notes.note_helpers import _get_task_lock
from app.notes.trash_store import get_trash_store
from app.persistence.locking import dedicated_lock_engine, named_lock, retry_on_named_lock_timeout
from app.shared import document_ownership as _document_ownership
from app.shared.document_ownership import (
    PAPER_READER_DIR_NAME,
    PAPER_READER_METADATA_FILE,
    invalidate_paper_document_ids,
    is_valid_document_id,
    paper_document_exists,
)
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler, get_app_dir
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import is_path_within_directory, validate_username

from .upload_schemas import PaperReaderDocumentItem

PAPER_READER_MARKDOWN_FILE = _document_ownership.PAPER_READER_MARKDOWN_FILE
PDF_MANIFEST_FILE = "pdf_manifest.json"
PAPER_PARSE_RESULT_FILE = "paper_parse_result.json"
PAPER_PARSE_RESULT_META_FILE = "paper_parse_result.meta.json"
_RESERVED_DOCUMENT_JSON_NAMES = frozenset(
    {
        PAPER_READER_METADATA_FILE.lower(),
        PDF_MANIFEST_FILE.lower(),
        PAPER_PARSE_RESULT_FILE.lower(),
        PAPER_PARSE_RESULT_META_FILE.lower(),
    }
)

logger = get_logger(__name__)


class PaperReaderStorageError(RuntimeError):
    """Raised when a paper-reader document cannot be persisted or read."""


class PaperReaderNameMismatchError(PaperReaderStorageError):
    def __init__(self, pdf_base_name: str, json_base_name: str) -> None:
        self.pdf_base_name = pdf_base_name
        self.json_base_name = json_base_name
        super().__init__("PDF and JSON file names do not match")


class PaperReaderRemotePersistenceError(PaperReaderStorageError):
    """Raised when configured object storage failed to persist or read a document file."""


class PaperReaderLocalPersistenceError(PaperReaderStorageError):
    """Raised when local storage did not persist a document file."""


@dataclass(frozen=True)
class PaperPlacement:
    """Where a paper lives: its folder, its course and the version of that placement."""

    folder_id: str | None
    course_id: str | None
    placement_version: int


class PaperPlacementConflictError(PaperReaderStorageError):
    """Raised when a move carries a `base_version` older than the stored placement."""

    def __init__(self, placement: PaperPlacement) -> None:
        self.placement = placement
        super().__init__("Paper placement changed")


def placement_from_metadata(metadata: dict[str, Any]) -> PaperPlacement:
    raw_version = metadata.get("placement_version")
    try:
        version = int(raw_version or 0)
    except (TypeError, ValueError):
        version = 0
    folder_id = metadata.get("folder_id")
    course_id = metadata.get("course_id")
    return PaperPlacement(
        folder_id=str(folder_id) if folder_id else None,
        course_id=str(course_id) if course_id else None,
        placement_version=version,
    )


@contextmanager
def locked_paper_parse(username: str, document_id: str) -> Iterator[None]:
    """Serialize paper parse queueing, artifact saving and deletion for one paper."""
    # Artifact and task writes inside the lock still need connections from the application pool.
    with (
        _get_task_lock(username, f"parse:{document_id}"),
        named_lock(f"paper-parse:{username}:{document_id}", bind=dedicated_lock_engine()),
    ):
        yield


def get_paper_reader_root_dir(username: str) -> str:
    return get_app_dir(os.path.join("users", validate_username(username), PAPER_READER_DIR_NAME))


def build_paper_reader_s3_prefix(username: str, document_id: str) -> str:
    return f"users/{validate_username(username)}/{PAPER_READER_DIR_NAME}/{document_id}"


def build_paper_reader_s3_root_prefix(username: str) -> str:
    return f"users/{validate_username(username)}/{PAPER_READER_DIR_NAME}/"


def build_paper_reader_s3_key(username: str, document_id: str, file_path: str) -> str:
    relative_path = PurePosixPath(file_path)
    if relative_path.is_absolute() or not relative_path.parts or ".." in relative_path.parts:
        raise PaperReaderStorageError("Invalid paper reader file path")
    return f"{build_paper_reader_s3_prefix(username, document_id)}/{relative_path.as_posix()}"


def safe_display_name(value: str) -> str:
    name = re.sub(r"\s+", " ", value.strip())
    name = name.replace("/", " ").replace("\\", " ")
    name = re.sub(r"[\x00-\x1f]", "", name).strip()
    return name[:180] or "Paper"


def slugify_name(value: str) -> str:
    slug = value.lower().strip()
    slug = re.sub(r"[^\w\s\-\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]", "", slug)
    slug = re.sub(r"\s+", "-", slug)
    slug = slug.strip("-_")
    return slug[:80] or "paper"


def validate_pdf_file_name(file_name: str) -> str:
    name = Path(file_name).name
    if not name.lower().endswith(".pdf"):
        raise PaperReaderStorageError("PDF file is required")
    if f"{Path(name).stem}.json".lower() in _RESERVED_DOCUMENT_JSON_NAMES:
        raise PaperReaderStorageError("Reserved PDF file name")
    return name


def validate_json_file_name(file_name: str) -> str:
    name = Path(file_name).name
    if not name.lower().endswith(".json"):
        raise PaperReaderStorageError("MinerU JSON file is required")
    if name.lower() in _RESERVED_DOCUMENT_JSON_NAMES:
        raise PaperReaderStorageError("Reserved JSON file name")
    return name


def parse_mineru_payload(data: bytes) -> dict[str, Any]:
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PaperReaderStorageError("Invalid MinerU JSON file") from exc
    if not isinstance(payload, dict):
        raise PaperReaderStorageError("MinerU JSON root must be an object")
    layout = _extract_mineru_layout(payload)
    if not layout["pages"]:
        raise PaperReaderStorageError("MinerU JSON does not contain readable PDF layout boxes")
    return payload


def read_paper_parse_checkpoint(document_dir: Path, input_sha: str) -> tuple[str, int] | None:
    """Load the paid parse result for this PDF input, or None when it is absent or stale."""
    body_path = str(Path(document_dir, PAPER_PARSE_RESULT_FILE))
    meta_path = str(Path(document_dir, PAPER_PARSE_RESULT_META_FILE))

    def accept(body: str, meta: dict[str, Any]) -> tuple[str, int] | None:
        if meta.get("input_sha256") != input_sha:
            return None
        pages = meta.get("pages")
        if not isinstance(pages, int) or pages < 1:
            return None
        return body, pages

    try:
        return UniversalFileHandler.load_checkpoint_pair(body_path, meta_path, accept)
    except (StorageReadError, StorageWriteError) as exc:
        raise PaperReaderStorageError(str(exc)) from exc


def write_paper_parse_checkpoint(
    document_dir: Path,
    layout_json: bytes,
    *,
    input_sha: str,
    pages: int,
) -> None:
    """Persist a validated paid parse result so a retry reuses it without paying again."""
    body_path = str(Path(document_dir, PAPER_PARSE_RESULT_FILE))
    meta_path = str(Path(document_dir, PAPER_PARSE_RESULT_META_FILE))
    body = layout_json.decode("utf-8")
    files = UniversalFileHandler.checkpoint_pair(
        body_path,
        body,
        meta_path,
        {"input_sha256": input_sha, "pages": int(pages)},
    )
    try:
        UniversalFileHandler.write_checkpoints(files)
    except StorageWriteError as exc:
        raise PaperReaderStorageError(str(exc)) from exc


def delete_paper_parse_checkpoint(document_dir: Path) -> None:
    """Best-effort removal of parse checkpoints once the saved artifacts supersede them."""
    for name in (PAPER_PARSE_RESULT_META_FILE, PAPER_PARSE_RESULT_FILE):
        path = str(Path(document_dir, name))
        try:
            if not UniversalFileHandler.remove(path):
                logger.warning("Could not remove paper parse checkpoint %s", path)
        except Exception:
            logger.warning("Could not remove paper parse checkpoint %s", path, exc_info=True)


def build_document_id(display_name: str, pdf_name: str, json_name: str, pdf_data: bytes, json_data: bytes) -> str:
    digest = hashlib.sha256()
    digest.update(pdf_name.encode("utf-8"))
    digest.update(json_name.encode("utf-8"))
    digest.update(pdf_data)
    digest.update(json_data)
    return f"{slugify_name(display_name)}-{digest.hexdigest()[:12]}"


def build_pdf_document_id(display_name: str, pdf_name: str, pdf_data: bytes) -> str:
    digest = hashlib.sha256()
    digest.update(b"paper-reader-pdf-parse")
    digest.update(pdf_name.encode("utf-8"))
    digest.update(pdf_data)
    return f"{slugify_name(display_name)}-{digest.hexdigest()[:12]}"


def prepare_paper_upload_identity(
    pdf_name: str,
    pdf_data: bytes,
    json_name: str,
    json_data: bytes,
    display_name: str | None,
) -> tuple[str, str, str, str]:
    """Return the validated file names, display name and base document id of a PDF + JSON upload."""
    pdf_file_name = validate_pdf_file_name(pdf_name)
    json_file_name = validate_json_file_name(json_name)
    pdf_base_name = Path(pdf_file_name).stem
    json_base_name = Path(json_file_name).stem
    if not display_name and pdf_base_name != json_base_name:
        raise PaperReaderNameMismatchError(pdf_base_name, json_base_name)
    clean_display_name = safe_display_name(display_name or pdf_base_name or json_base_name)
    base_id = build_document_id(clean_display_name, pdf_file_name, json_file_name, pdf_data, json_data)
    return pdf_file_name, json_file_name, clean_display_name, base_id


def build_pdf_manifest(pdf_name: str, pdf_data: bytes) -> dict[str, dict[str, Any]]:
    pdf_hash = hashlib.sha256(pdf_data).hexdigest()[:16]
    return {
        pdf_hash: {
            "original_name": pdf_name,
            "hash_name": pdf_name,
            "pages": 0,
        }
    }


def build_markdown_from_mineru(display_name: str, payload: dict[str, Any]) -> str:
    layout = _extract_mineru_layout(payload)
    lines = [f"# {display_name}", ""]
    pages = sorted(layout["pages"], key=lambda page: page["pageIndex"])
    for page in pages:
        page_index = int(page["pageIndex"])
        lines.extend([f"<!-- page {page_index + 1} -->", ""])
        for block in page.get("blocks", []):
            text = " ".join(str(block.get("text") or "").split())
            block_type = str(block.get("type") or "")
            if not text or block_type in {"image", "table"}:
                continue
            lines.extend([text, ""])
    return "\n".join(lines).strip() + "\n"


def json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def _document_content_type(file_path: str) -> str:
    content_type = get_document_media_type(file_path)
    if content_type.startswith("text/"):
        content_type = f"{content_type}; charset=utf-8"
    return content_type


def store_document_files(
    username: str,
    document_id: str,
    document_dir: Path,
    files: list[tuple[str, bytes]],
) -> None:
    """Write document-relative files through UniversalFileHandler, metadata last.

    Files are written in order, so the metadata file goes last to mark a complete
    document. When object storage is active, a failed object upload removes the
    local copy and raises `PaperReaderRemotePersistenceError`.
    """
    remote = use_object_storage()
    try:
        for file_path, data in files:
            path = Path(document_dir, file_path)
            persisted = UniversalFileHandler.write_bytes(
                str(path),
                data,
                content_type=_document_content_type(file_path),
                require_s3_sync=remote,
            )
            if persisted:
                continue
            if remote:
                raise PaperReaderRemotePersistenceError(build_paper_reader_s3_key(username, document_id, file_path))
            raise PaperReaderLocalPersistenceError(f"Failed to write {file_path}")
    finally:
        invalidate_paper_document_ids(username)


def _apply_placement(metadata: dict[str, Any], placement: PaperPlacement) -> None:
    metadata["placement_version"] = placement.placement_version
    for key, value in (("folder_id", placement.folder_id), ("course_id", placement.course_id)):
        if value:
            metadata[key] = value
        else:
            metadata.pop(key, None)


def create_paper_reader_document(
    *,
    username: str,
    pdf_name: str,
    pdf_data: bytes,
    json_name: str,
    json_data: bytes,
    display_name: str | None,
    document_id: str | None = None,
    folder_id: str | None = None,
    course_id: str | None = None,
) -> PaperReaderDocumentItem:
    username = validate_username(username)
    pdf_file_name, json_file_name, clean_display_name, base_id = prepare_paper_upload_identity(
        pdf_name, pdf_data, json_name, json_data, display_name
    )

    payload = parse_mineru_payload(json_data)
    selected_id = document_id or base_id
    document_dir = resolve_document_dir(username, selected_id)
    try:
        existing = get_document_metadata(username, selected_id)
    except FileNotFoundError:
        existing = None
    if existing is not None and str(existing.get("parse_status") or "completed") == "completed":
        return build_document_item(username, selected_id)

    manifest = build_pdf_manifest(pdf_file_name, pdf_data)
    markdown = build_markdown_from_mineru(clean_display_name, payload)
    storage_prefix = build_paper_reader_s3_prefix(username, selected_id)
    created_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    metadata: dict[str, Any] = {
        "version": 1,
        "document_id": selected_id,
        "display_name": clean_display_name,
        "pdf_file_name": pdf_file_name,
        "json_file_name": json_file_name,
        "markdown_file_name": PAPER_READER_MARKDOWN_FILE,
        "storage_prefix": storage_prefix,
        "created_at": created_at,
        "updated_at": created_at,
    }
    _apply_placement(
        metadata,
        placement_from_metadata(existing)
        if existing is not None
        else PaperPlacement(folder_id=folder_id, course_id=course_id, placement_version=0),
    )

    with retry_on_named_lock_timeout(lambda: folder_projection_lock("paper.layout", str(document_dir))):
        store_document_files(
            username,
            selected_id,
            document_dir,
            [
                (pdf_file_name, pdf_data),
                (json_file_name, json_data),
                (PAPER_READER_MARKDOWN_FILE, markdown.encode("utf-8")),
                (PDF_MANIFEST_FILE, json_bytes(manifest)),
                (PAPER_READER_METADATA_FILE, json_bytes(metadata)),
            ],
        )
        _register_paper_artifacts(str(document_dir), pdf_file_name, pdf_data, json_file_name, json_data, payload)

    return build_document_item(username, selected_id)


def create_paper_reader_draft(
    *,
    username: str,
    pdf_name: str,
    pdf_data: bytes,
    display_name: str | None,
    document_id: str | None = None,
    folder_id: str | None = None,
    course_id: str | None = None,
) -> PaperReaderDocumentItem:
    """Save the PDF and a parse-status draft before the MinerU parse task is queued."""
    username = validate_username(username)
    pdf_file_name = validate_pdf_file_name(pdf_name)
    clean_display_name = safe_display_name(display_name or Path(pdf_file_name).stem)
    selected_id = document_id or build_pdf_document_id(clean_display_name, pdf_file_name, pdf_data)
    document_dir = resolve_document_dir(username, selected_id)

    storage_prefix = build_paper_reader_s3_prefix(username, selected_id)
    created_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    metadata: dict[str, Any] = {
        "version": 1,
        "document_id": selected_id,
        "display_name": clean_display_name,
        "pdf_file_name": pdf_file_name,
        "json_file_name": "",
        "markdown_file_name": PAPER_READER_MARKDOWN_FILE,
        "storage_prefix": storage_prefix,
        "parse_status": "parsing",
        "parse_error": None,
        "parse_task_id": None,
        "created_at": created_at,
        "updated_at": created_at,
    }
    _apply_placement(metadata, PaperPlacement(folder_id=folder_id, course_id=course_id, placement_version=0))
    store_document_files(
        username,
        selected_id,
        document_dir,
        [
            (pdf_file_name, pdf_data),
            (PAPER_READER_METADATA_FILE, json_bytes(metadata)),
        ],
    )
    return build_document_item(username, selected_id)


def complete_paper_reader_parse(
    *,
    username: str,
    document_id: str,
    layout_json: bytes,
    payload: dict[str, Any],
    parse_task_id: str | None = None,
    pages: int | None = None,
    pdf_source: Artifact | None = None,
) -> PaperReaderDocumentItem:
    """Write parsed JSON, Markdown, manifest and completed metadata for one paper."""
    username = validate_username(username)
    document_dir = resolve_document_dir(username, document_id)
    metadata = _read_document_metadata(username, document_id, document_dir)
    if metadata is None:
        raise FileNotFoundError(document_id)
    pdf_file_name = str(metadata.get("pdf_file_name") or "")
    if not pdf_file_name:
        raise PaperReaderStorageError("PaperReader document is missing its PDF")
    json_file_name = validate_json_file_name(f"{Path(pdf_file_name).stem}.json")
    display_name = str(metadata.get("display_name") or Path(pdf_file_name).stem)
    pdf_data = read_document_file_bytes(username, document_id, pdf_file_name)
    if pdf_source and (
        pdf_source.key != pdf_file_name
        or (pdf_source.content_ref or {}).get("sha256") != hashlib.sha256(pdf_data).hexdigest()
    ):
        raise PaperReaderStorageError("Paper PDF changed during parsing")
    markdown = build_markdown_from_mineru(display_name, payload)
    manifest = build_pdf_manifest(pdf_file_name, pdf_data)
    updated_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    updated_metadata: dict[str, Any] = {
        **metadata,
        "json_file_name": json_file_name,
        "markdown_file_name": PAPER_READER_MARKDOWN_FILE,
        "parse_status": "completed",
        "parse_task_id": parse_task_id or metadata.get("parse_task_id"),
        "parse_pages": max(1, pages) if pages else metadata.get("parse_pages"),
        "updated_at": updated_at,
    }
    updated_metadata.pop("parse_error", None)
    with retry_on_named_lock_timeout(lambda: folder_projection_lock("paper.layout", str(document_dir))):
        store_document_files(
            username,
            document_id,
            document_dir,
            [
                (json_file_name, layout_json),
                (PAPER_READER_MARKDOWN_FILE, markdown.encode("utf-8")),
                (PDF_MANIFEST_FILE, json_bytes(manifest)),
                (PAPER_READER_METADATA_FILE, json_bytes(updated_metadata)),
            ],
        )
        _register_paper_artifacts(
            str(document_dir), pdf_file_name, pdf_data, json_file_name, layout_json, payload, pdf_source=pdf_source
        )
    return build_document_item(username, document_id)


def update_paper_parse_state(
    username: str,
    document_id: str,
    *,
    status: str,
    error: str | None = None,
    parse_task_id: str | None = None,
) -> None:
    """Persist parse status and failure reason on a paper draft."""
    changes: dict[str, Any] = {"parse_status": status}
    if error is not None:
        changes["parse_error"] = error[:1000]
    if parse_task_id is not None:
        changes["parse_task_id"] = parse_task_id
    update_document_metadata(
        username,
        document_id,
        changes,
        clear_keys={"parse_error"} if status != "failed" else None,
    )


def _source_entry(kind: str, name: str, data: bytes) -> dict[str, Any]:
    return {"kind": kind, "key": name, "path": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def read_paper_parse_input(username: str, document_id: str, pdf_name: str) -> tuple[Artifact, bytes]:
    """Read the referenced PDF from authoritative storage, including on a worker with a stale local copy."""
    folder = str(resolve_document_dir(username, document_id))
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)
    pdf_name = validate_pdf_file_name(pdf_name)
    source = store.head(workspace, "source.paper", pdf_name)
    ref = (source.content_ref or {}) if source else {}
    if source and ref.get("type") == "reference" and ref.get("path") == pdf_name:
        data = read_document_file_bytes(username, document_id, ref["path"])
        if ref.get("sha256") == hashlib.sha256(data).hexdigest():
            return source, data
    else:
        data = read_document_file_bytes(username, document_id, pdf_name)

    entry = _source_entry("source.paper", pdf_name, data)
    del data
    (source,) = register_source_artifacts(folder, [entry])
    ref = source.content_ref or {}
    if ref.get("type") != "reference" or ref.get("path") != pdf_name:
        raise PaperReaderStorageError("Invalid paper PDF reference")
    data = read_document_file_bytes(username, document_id, ref["path"])
    if ref.get("sha256") != hashlib.sha256(data).hexdigest():
        raise PaperReaderStorageError("Paper PDF changed during registration")
    return source, data


def _record_layout(
    folder: str, pdf_source: Artifact, json_name: str, json_data: bytes, payload: dict[str, Any],
) -> Artifact:
    (json_source,) = register_source_artifacts(folder, [_source_entry("source.paper_json", json_name, json_data)])
    return record_paper_layout(
        folder, json_name, payload, producer="user", input_lineage=input_lineage_of(json_source, pdf_source)
    )


def _register_paper_artifacts(
    task_folder: str,
    pdf_file_name: str,
    pdf_data: bytes,
    json_file_name: str,
    json_data: bytes,
    payload: dict[str, Any],
    *,
    pdf_source: Artifact | None = None,
) -> None:
    def register() -> None:
        source = pdf_source or register_source_artifacts(
            task_folder, [_source_entry("source.paper", pdf_file_name, pdf_data)]
        )[0]
        _record_layout(task_folder, source, json_file_name, json_data, payload)

    best_effort_record("paper.sources", register, task_folder=task_folder)


def read_translation_layout(username: str, document_id: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """Pin the input versions before a batch can pay for any block."""
    folder = str(resolve_document_dir(username, document_id))
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()

    def read_head(layout: Artifact) -> dict[str, Any]:
        text = store.read_text(layout, strict=True)
        if text is None:
            raise PaperReaderStorageError("Missing paper layout file")
        return migrate_payload("paper.layout", text)

    def current_layout(*, register: bool) -> tuple[Artifact, dict[str, Any], str] | None:
        metadata = get_document_metadata(username, document_id)
        json_name = validate_json_file_name(str(metadata.get("json_file_name") or ""))
        pdf_name = validate_pdf_file_name(str(metadata.get("pdf_file_name") or ""))
        raw = read_document_file_bytes(username, document_id, json_name)
        payload = migrate_payload("paper.layout", raw.decode("utf-8"))
        if not payload.get("pages"):
            raise PaperReaderStorageError("Unreadable paper layout")

        # The reader derives formula markup from the file with the current extractor.
        layout = store.head(workspace, "paper.layout", json_name)
        if layout is not None:
            data = read_head(layout)
            if data == payload:
                return layout, data, pdf_name
        if not register:
            return None
        pdf, _ = read_paper_parse_input(username, document_id, pdf_name)
        layout = _record_layout(folder, pdf, json_name, raw, payload)
        data = read_head(layout)
        if data != payload:
            raise PaperReaderStorageError("Registered paper layout differs from the document")
        return layout, data, pdf_name

    current = current_layout(register=False)
    if current is None:
        with locked_paper_parse(username, document_id):
            if not is_paper_reader_document(username, document_id, strict=True):
                raise FileNotFoundError(document_id)
            with retry_on_named_lock_timeout(lambda: folder_projection_lock("paper.layout", folder)):
                current = current_layout(register=True)
                assert current is not None
    layout, data, pdf_name = current

    lineage = layout.input_lineage
    inputs = lineage.get("inputs") if isinstance(lineage, dict) else lineage
    source = next(
        (
            ref for ref in inputs or []
            if isinstance(ref, dict) and ref.get("kind") == "source.paper" and ref.get("key") == pdf_name
        ),
        None,
    )
    if source is None:
        # A migrated layout may carry only a reference to its previous version.
        pdf = store.head(workspace, "source.paper", pdf_name)
        if pdf is None:
            with locked_paper_parse(username, document_id):
                if not is_paper_reader_document(username, document_id, strict=True):
                    raise FileNotFoundError(document_id)
                pdf, _ = read_paper_parse_input(username, document_id, pdf_name)
        source = artifact_ref(pdf)
    return data, {"inputs": [{**ref, "workspace": workspace} for ref in (artifact_ref(layout), source)]}


def resolve_document_dir(username: str, document_id: str) -> Path:
    """The paper's own folder, a direct child of the user's library; it need not exist yet."""
    if not is_valid_document_id(document_id):
        raise PaperReaderStorageError("Invalid paper reader document ID")
    root_dir = Path(get_paper_reader_root_dir(username)).resolve()
    document_dir = Path(root_dir, document_id).resolve()
    # A link that resolves to the library, a nested folder or another paper is not this paper's folder.
    if document_dir != root_dir / document_id or (document_dir.exists() and not document_dir.is_dir()):
        raise PaperReaderStorageError("Invalid paper reader document path")
    return document_dir


def paper_reader_document_files_exist(username: str, document_id: str, *, strict: bool = False) -> bool:
    """Whether the paper's files exist, ignoring trash state.

    With ``strict``, False means confirmed absence and a failed lookup raises StorageReadError.
    """
    try:
        document_dir = resolve_document_dir(username, document_id)
    except PaperReaderStorageError:
        return False
    if strict and use_object_storage():
        try:
            return read_remote_metadata(username, document_id, strict=True) is not None
        except PaperReaderStorageError as exc:
            raise StorageReadError("Could not check the paper; try again later") from exc
    return paper_document_exists(
        document_dir=document_dir,
        use_s3=use_object_storage(),
        read_remote_metadata=lambda: read_remote_metadata(username, document_id),
    )


def is_paper_reader_document(username: str, document_id: str, *, strict: bool = False) -> bool:
    """Whether this uploaded paper is in the user's library: its files exist and it is not trashed.

    With ``strict``, False means confirmed absence and a failed lookup raises StorageReadError.
    """
    if not paper_reader_document_files_exist(username, document_id, strict=strict):
        return False
    return document_id not in get_trash_store().trashed_ids_of_owner(username, "paper")


def read_metadata(document_dir: Path) -> dict[str, Any] | None:
    metadata_path = Path(document_dir, PAPER_READER_METADATA_FILE)
    if not metadata_path.is_file():
        return None
    try:
        payload = json.loads(metadata_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    return payload if isinstance(payload, dict) else None


def _metadata_updated_at(metadata: dict[str, Any]) -> float:
    updated_at = metadata.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at:
        return 0.0
    try:
        return datetime.fromisoformat(updated_at.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _last_modified_timestamp(last_modified: Any, fallback: float) -> float:
    if isinstance(last_modified, datetime):
        return last_modified.timestamp()
    return fallback


def _remote_document_size_mtime(
    username: str, document_id: str, metadata: dict[str, Any]
) -> tuple[int, float]:
    """Read the object size and modification time from object storage, with metadata fallback."""
    metadata_mtime = _metadata_updated_at(metadata)
    try:
        s3 = S3Service()
    except Exception:
        return 0, metadata_mtime
    for name in (
        PAPER_READER_MARKDOWN_FILE,
        str(metadata.get("pdf_file_name") or ""),
        PAPER_READER_METADATA_FILE,
    ):
        if not name:
            continue
        try:
            info = s3.get_object_metadata(build_paper_reader_s3_key(username, document_id, name))
        except Exception:
            logger.warning(
                "Could not read PaperReader object metadata for %s/%s",
                document_id,
                name,
                exc_info=True,
            )
            info = None
        if isinstance(info, dict):
            mtime = _last_modified_timestamp(info.get("last_modified"), metadata_mtime)
            try:
                size = int(info.get("size") or 0)
            except (TypeError, ValueError):
                size = 0
            return size, mtime
    return 0, metadata_mtime


def build_document_item(username: str, document_id: str) -> PaperReaderDocumentItem:
    document_dir = resolve_document_dir(username, document_id)
    if use_object_storage():
        remote_metadata = read_remote_metadata(username, document_id, strict=True)
        if remote_metadata is None:
            raise FileNotFoundError(document_id)
        size, mtime = _remote_document_size_mtime(username, document_id, remote_metadata)
        return build_document_item_from_metadata(
            username=username,
            document_id=document_id,
            metadata=remote_metadata,
            size=size,
            mtime=mtime,
        )
    metadata = read_metadata(document_dir) or {}
    markdown_path = Path(document_dir, PAPER_READER_MARKDOWN_FILE)
    if markdown_path.is_file():
        stat = markdown_path.stat()
    else:
        pdf_path = Path(document_dir, str(metadata.get("pdf_file_name") or ""))
        stat_path = pdf_path if metadata.get("pdf_file_name") and pdf_path.is_file() else Path(
            document_dir, PAPER_READER_METADATA_FILE
        )
        stat = stat_path.stat()
    return build_document_item_from_metadata(
        username=username,
        document_id=document_id,
        metadata=metadata,
        size=stat.st_size,
        mtime=stat.st_mtime,
    )


def build_document_item_from_metadata(
    *,
    username: str,
    document_id: str,
    metadata: dict[str, Any],
    size: int,
    mtime: float,
) -> PaperReaderDocumentItem:
    raw_parse_status = metadata.get("parse_status")
    parse_status: Literal["parsing", "completed", "failed"]
    if raw_parse_status == "parsing":
        parse_status = "parsing"
    elif raw_parse_status == "failed":
        parse_status = "failed"
    else:
        parse_status = "completed"
    parse_error = metadata.get("parse_error")
    parse_task_id = metadata.get("parse_task_id")
    placement = placement_from_metadata(metadata)
    return PaperReaderDocumentItem(
        task_id=document_id,
        file_name=PAPER_READER_MARKDOWN_FILE,
        mtime=mtime,
        size=size,
        display_name=str(metadata.get("display_name") or document_id),
        created_at=str(metadata.get("created_at") or ""),
        folder_id=placement.folder_id,
        placement_version=placement.placement_version,
        course_id=placement.course_id,
        storage_prefix=str(metadata.get("storage_prefix") or build_paper_reader_s3_prefix(username, document_id)),
        pdf_file_name=str(metadata.get("pdf_file_name") or ""),
        json_file_name=str(metadata.get("json_file_name") or ""),
        parse_status=parse_status,
        parse_error=str(parse_error) if parse_error else None,
        parse_task_id=str(parse_task_id) if parse_task_id else None,
    )


def read_remote_file_bytes(username: str, document_id: str, file_name: str, *, strict: bool = False) -> bytes | None:
    """Read one object; `strict` keeps service errors visible so None only means the file is gone."""
    if not use_object_storage():
        return None
    try:
        return S3Service().get_object_bytes(build_paper_reader_s3_key(username, document_id, file_name), strict=strict)
    except Exception as exc:
        if strict:
            raise PaperReaderRemotePersistenceError("Failed to read PaperReader file from object storage") from exc
        return None


def read_remote_metadata(username: str, document_id: str, *, strict: bool = False) -> dict[str, Any] | None:
    data = read_remote_file_bytes(username, document_id, PAPER_READER_METADATA_FILE, strict=strict)
    if not data:
        return None
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def list_remote_paper_reader_documents(username: str) -> list[PaperReaderDocumentItem]:
    if not use_object_storage():
        return []

    prefix = build_paper_reader_s3_root_prefix(username)
    try:
        # Strict listing: `list_files` turns a ClientError into [], which would pretend
        # the whole library vanished during an outage.
        files = S3Service().list_files_strict(prefix=prefix)
    except Exception as exc:
        # An outage must surface as a failure, not as an empty library pretending the papers are gone.
        raise PaperReaderStorageError("Failed to list PaperReader documents") from exc

    metadata_files = [file for file in files if str(file.get("name", "")).endswith(f"/{PAPER_READER_METADATA_FILE}")]
    items: list[PaperReaderDocumentItem] = []
    for file in metadata_files:
        key = str(file.get("name", ""))
        document_id = Path(key).parent.name
        # A strict metadata read keeps a timeout a visible failure; only a genuinely
        # missing metadata object (None) drops the paper, each object read once.
        try:
            metadata = read_remote_metadata(username, document_id, strict=True)
        except Exception as exc:
            raise PaperReaderStorageError("Failed to read PaperReader document metadata") from exc
        if not metadata:
            continue
        markdown_info = next(
            (
                candidate
                for candidate in files
                if candidate.get("name") == build_paper_reader_s3_key(username, document_id, PAPER_READER_MARKDOWN_FILE)
            ),
            None,
        )
        fallback_name = str(metadata.get("pdf_file_name") or "")
        fallback_info = (
            next(
                (
                    candidate
                    for candidate in files
                    if candidate.get("name") == build_paper_reader_s3_key(username, document_id, fallback_name)
                ),
                None,
            )
            if fallback_name
            else None
        )
        info = markdown_info or fallback_info or file
        mtime = _last_modified_timestamp(info.get("last_modified"), _metadata_updated_at(metadata))
        size = int(info.get("size", 0)) if info else 0
        items.append(
            build_document_item_from_metadata(
                username=username,
                document_id=document_id,
                metadata=metadata,
                size=size,
                mtime=mtime,
            )
        )
    return items


def list_paper_reader_documents(
    username: str, *, include_trashed: bool = False
) -> list[PaperReaderDocumentItem]:
    """List the user's papers; trashed papers are left out unless `include_trashed`."""
    trashed = set() if include_trashed else get_trash_store().trashed_ids_of_owner(username, "paper")
    items: list[PaperReaderDocumentItem]
    if use_object_storage():
        items = list_remote_paper_reader_documents(username)
        if trashed:
            items = [item for item in items if item.task_id not in trashed]
        items.sort(key=lambda item: -item.mtime)
        return items
    root_dir = Path(get_paper_reader_root_dir(username))
    if not root_dir.exists():
        return []
    items = []
    for child in root_dir.iterdir():
        # A stray link or folder that no paper route accepts is skipped, so the other papers stay listed.
        if not child.is_dir() or child.name in trashed or not paper_reader_document_files_exist(username, child.name):
            continue
        metadata = read_metadata(child)
        if not metadata:
            continue
        items.append(build_document_item(username, child.name))
    items.sort(key=lambda item: -item.mtime)
    return items


def _read_document_metadata(
    username: str, document_id: str, document_dir: Path
) -> dict[str, Any] | None:
    """Read the authoritative document metadata.

    When object storage is active the shared object copy is authoritative; a local
    file is only a per-instance cache and may be missing or stale after a worker on
    another instance completes or mutates the paper.
    """
    if use_object_storage():
        return read_remote_metadata(username, document_id, strict=True)
    return read_metadata(document_dir)


def get_document_metadata(username: str, document_id: str) -> dict[str, Any]:
    document_dir = resolve_document_dir(username, document_id)
    metadata = _read_document_metadata(username, document_id, document_dir)
    if metadata is None:
        raise FileNotFoundError(document_id)
    return metadata


def _store_document_metadata(
    username: str,
    document_id: str,
    document_dir: Path,
    metadata: dict[str, Any],
) -> None:
    """Persist one metadata snapshot locally and to object storage."""
    metadata = {**metadata, "updated_at": datetime.now(UTC).isoformat().replace("+00:00", "Z")}
    metadata = {key: value for key, value in metadata.items() if value is not None}
    store_document_files(username, document_id, document_dir, [(PAPER_READER_METADATA_FILE, json_bytes(metadata))])


def update_document_metadata(
    username: str,
    document_id: str,
    changes: dict[str, Any],
    *,
    clear_keys: set[str] | None = None,
) -> None:
    """Merge `changes` into the document metadata and persist it locally and to object storage."""
    document_dir = resolve_document_dir(username, document_id)
    # The whole file is rewritten, so concurrent changes to one paper take turns.
    with locked_paper_parse(username, document_id):
        metadata = _read_document_metadata(username, document_id, document_dir)
        if metadata is None:
            raise FileNotFoundError(document_id)
        metadata = {**metadata, **changes}
        for key in clear_keys or ():
            metadata.pop(key, None)
        _store_document_metadata(username, document_id, document_dir, metadata)


def move_paper_reader_document(
    username: str,
    document_id: str,
    *,
    base_version: int,
    folder_id: str | None,
    course_id: str | None,
    keep_course: bool,
) -> PaperPlacement:
    """Set a paper's folder placement, or return it unchanged when it already sits there.

    A target equal to the stored placement succeeds regardless of `base_version`, so
    retrying the same request is safe. Any other change requires the current version.
    """
    document_dir = resolve_document_dir(username, document_id)
    with locked_paper_parse(username, document_id):
        metadata = _read_document_metadata(username, document_id, document_dir)
        if metadata is None:
            raise FileNotFoundError(document_id)
        current = placement_from_metadata(metadata)
        target_course = current.course_id if keep_course else course_id
        if folder_id == current.folder_id and target_course == current.course_id:
            return current
        if base_version != current.placement_version:
            raise PaperPlacementConflictError(current)
        updated = PaperPlacement(
            folder_id=folder_id,
            course_id=target_course,
            placement_version=current.placement_version + 1,
        )
        metadata = dict(metadata)
        _apply_placement(metadata, updated)
        _store_document_metadata(username, document_id, document_dir, metadata)
        return updated


def rename_paper_reader_document(username: str, document_id: str, new_title: str) -> str:
    """Set the display name of an uploaded paper; the stored note.md keeps its original heading."""
    display_name = safe_display_name(new_title)
    update_document_metadata(username, document_id, {"display_name": display_name})
    return display_name


def document_files_are_remote() -> bool:
    """Whether paper files are read from object storage rather than the local cache."""
    return use_object_storage()


def _read_remote_file_required(username: str, document_id: str, file_name: str) -> bytes:
    data = read_remote_file_bytes(username, document_id, file_name, strict=True)
    if data is None:
        raise FileNotFoundError(file_name)
    return data


def read_document_text_file(username: str, document_id: str, file_name: str) -> str:
    if file_name != PAPER_READER_MARKDOWN_FILE:
        raise PaperReaderStorageError("Invalid markdown file name")
    if use_object_storage():
        return _read_remote_file_required(username, document_id, file_name).decode("utf-8")
    return get_document_file_path(username, document_id, file_name).read_text(encoding="utf-8")


def read_document_json(username: str, document_id: str, file_name: str) -> dict[str, Any]:
    if use_object_storage():
        return json.loads(_read_remote_file_required(username, document_id, file_name).decode("utf-8"))
    return json.loads(get_document_file_path(username, document_id, file_name).read_text(encoding="utf-8"))


def read_document_file_bytes(username: str, document_id: str, file_path: str) -> bytes:
    if use_object_storage():
        return _read_remote_file_required(username, document_id, file_path)
    return get_document_file_path(username, document_id, file_path).read_bytes()


def get_remote_document_file_size(username: str, document_id: str, file_path: str) -> int:
    """Return the object-storage size of one paper file; missing objects raise FileNotFoundError."""
    key = build_paper_reader_s3_key(username, document_id, file_path)
    try:
        metadata = S3Service().get_object_metadata(key, strict=True)
    except Exception as exc:
        raise PaperReaderStorageError("Failed to read PaperReader file metadata from object storage") from exc
    if metadata is None:
        raise FileNotFoundError(file_path)
    return int(metadata.get("size") or 0)


def read_document_file_range(username: str, document_id: str, file_path: str, start: int, end: int) -> bytes:
    """Read inclusive bytes `start..end` of one paper file from object storage."""
    key = build_paper_reader_s3_key(username, document_id, file_path)
    try:
        response = S3Service().get_object_range(key, start, end)
    except Exception as exc:
        raise PaperReaderStorageError("Failed to read PaperReader file range from object storage") from exc
    if response is None:
        raise FileNotFoundError(file_path)
    body = response["Body"]
    try:
        return body.read()
    finally:
        close = getattr(body, "close", None)
        if callable(close):
            close()


def get_document_file_path(username: str, document_id: str, file_path: str) -> Path:
    if ".." in Path(file_path).parts:
        raise PaperReaderStorageError("Path traversal detected")
    document_dir = resolve_document_dir(username, document_id)
    path = Path(document_dir, file_path).resolve()
    if not is_path_within_directory(str(path), str(document_dir)):
        raise PaperReaderStorageError("Path traversal detected")
    if not path.is_file():
        raise FileNotFoundError(file_path)
    return path


def get_document_media_type(file_path: str) -> str:
    return mimetypes.guess_type(file_path)[0] or "application/octet-stream"


def get_document_pdf_manifest(username: str, document_id: str) -> dict[str, Any]:
    try:
        return read_document_json(username, document_id, PDF_MANIFEST_FILE)
    except FileNotFoundError:
        return {}


def get_document_mineru_layout(username: str, document_id: str) -> dict[str, Any]:
    document_dir = resolve_document_dir(username, document_id)
    best_effort_record(
        "legacy_artifacts",
        lambda: ensure_task_artifacts(str(document_dir), producer="legacy"),
        document_id=document_id,
    )
    metadata = _read_document_metadata(username, document_id, document_dir)
    if metadata is None:
        raise FileNotFoundError(document_id)
    json_file = str(metadata.get("json_file_name") or "")
    if not json_file:
        return {"pages": [], "source_file": None}
    payload = read_document_json(username, document_id, json_file)
    return _extract_mineru_layout(payload, json_file)


def read_document_pdf_bytes(username: str, document_id: str) -> bytes:
    """Read the original PDF for a PaperReader document from local disk or object storage."""
    document_dir = resolve_document_dir(username, document_id)
    metadata = _read_document_metadata(username, document_id, document_dir)
    if metadata is None:
        raise FileNotFoundError(document_id)
    pdf_file = str(metadata.get("pdf_file_name") or "")
    if not pdf_file:
        raise FileNotFoundError(document_id)
    return read_document_file_bytes(username, document_id, pdf_file)
