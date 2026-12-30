import json
from collections.abc import Callable, Collection, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.kernel.artifact_legacy import record_paper_translation
from app.kernel.artifacts import best_effort_record, get_artifact_store, workspace_for_task_folder
from app.kernel.recipe_runner import SavedResult
from app.llm.translation_errors import TranslationError
from app.notes.note_helpers import _get_task_lock
from app.notes.trash_store import get_trash_store
from app.persistence.locking import NamedLockTimeout, named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

from .translation_layers import (
    INPUT_LINEAGE_KEY,
    LAYER_KEY,
    PAID_BLOCKS_KEY,
    TRASHED_LAYERS_KEY,
    block_content,
    displaced_by,
    empty_translation_store,
    parse_trash_item_id,
    resolve_layers,
    translation_language,
    trash_item_id,
)

logger = get_logger(__name__)

TRANSLATIONS_FILE_NAME = "paper_reader_translations.json"
_PRIVATE_KEYS = (PAID_BLOCKS_KEY, LAYER_KEY, TRASHED_LAYERS_KEY, INPUT_LINEAGE_KEY)


class TranslationNotFoundError(LookupError):
    """Raised when the translation or its block does not exist for the user's paper."""


def _lock_timeout_seconds() -> int:
    from app.notes.note_store import NOTE_LOCK_TIMEOUT_SECONDS

    return NOTE_LOCK_TIMEOUT_SECONDS


def timestamp() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


@contextmanager
def locked_translation(username: str, task_id: str) -> Iterator[None]:
    """Serialize translation reads, writes, deletion and purge for one paper across processes."""
    name = f"translation:{username}:{task_id}"
    timeout = _lock_timeout_seconds()
    process_lock = _get_task_lock(username, f"translation:{task_id}")
    if not process_lock.acquire(timeout=timeout):
        raise NamedLockTimeout(name)
    try:
        with named_lock(name, timeout=timeout):
            yield
    finally:
        process_lock.release()


def get_translation_store_path(username: str, task_id: str) -> str:
    task_dir = resolve_user_task_folder(username, task_id)
    return str(Path(task_dir, TRANSLATIONS_FILE_NAME))


def translation_source_exists(username: str, task_id: str) -> bool:
    """True when the user still owns the PaperReader document; a failed lookup raises StorageReadError."""
    from app.paper_reader.storage_service import PaperReaderStorageError, is_paper_reader_document

    try:
        return is_paper_reader_document(username, task_id, strict=True)
    except (PaperReaderStorageError, ValueError):
        return False


def delete_translation_store(username: str, task_id: str) -> bool:
    """Remove the persisted translation file; False when it could not be confirmed gone."""
    try:
        path = get_translation_store_path(username, task_id)
        return UniversalFileHandler.remove(path, strict=True)
    except Exception:
        logger.exception("Failed to delete paper-reader translations for task %s", task_id)
        return False


def read_translation_store(username: str, task_id: str, file_name: str) -> dict[str, Any]:
    """The stored translation, empty when there is none; an unreadable store raises StorageReadError."""
    return _read_store(username, task_id, file_name)[0]


def _replacement_matches(store: dict[str, Any], block_id: str, replaces: str) -> bool:
    if block_id in store["blocks"]:
        block = store["blocks"][block_id]
        return isinstance(block, dict) and block_version(block) == replaces
    return any(
        isinstance(block := layer["blocks"].get(block_id), dict) and block_version(block) == replaces
        for layer in store.get(TRASHED_LAYERS_KEY, {}).values()
    )


def _staged_reply_waiting(entry: dict[str, Any], store: dict[str, Any], block_id: str) -> bool:
    if not entry.get("unsaved"):
        return False
    if "replaces" in entry:
        return _replacement_matches(store, block_id, entry["replaces"])
    shared_block = store["blocks"].get(block_id)
    return shared_block is None or block_version(shared_block) < entry["paid_at"]


def _read_store(
    username: str, task_id: str, file_name: str, *, strict: bool = False
) -> tuple[dict[str, Any], bool]:
    """The translation, and whether this machine's copy holds paid replies storage has not received.

    Local paid entries join ``PAID_BLOCKS_KEY`` only while they are still waiting to be delivered:
    a reply already present as a block in the shared store, or superseded by a newer one, is stale.
    """
    path = get_translation_store_path(username, task_id)
    store = _parse_store(UniversalFileHandler.read_current_file, path, task_id, strict=strict)
    if store is None:
        store = empty_translation_store(file_name)
    local = _parse_store(UniversalFileHandler.read_local_copy, path, task_id) or {}
    waiting = {
        block_id: entry
        for block_id, entry in (local.get(PAID_BLOCKS_KEY) or {}).items()
        if _staged_reply_waiting(entry, store, block_id)
    }
    if waiting:
        store[PAID_BLOCKS_KEY] = {**(store.get(PAID_BLOCKS_KEY) or {}), **waiting}
    return store, bool(waiting)


def _parse_store(
    read: Callable[[str], str | None], path: str, task_id: str, *, strict: bool = False
) -> dict[str, Any] | None:
    try:
        content = read(path)
        if content is None:
            return None
        payload = json.loads(content)
        if not isinstance(payload, dict) or not isinstance(payload.get("blocks"), dict):
            raise ValueError("Invalid translation document")
    except ValueError as exc:
        if strict:
            raise TranslationError("Could not read paper translations") from exc
        logger.warning("Invalid paper-reader translation cache for task %s", task_id)
        return None
    layer = payload.get(LAYER_KEY)
    if type(layer) is not int or layer < 0:
        payload.pop(LAYER_KEY, None)
    layers = payload.pop(TRASHED_LAYERS_KEY, None)
    if isinstance(layers, dict):
        valid_layers = {
            str(int(key)): value for key, value in layers.items()
            if key.isdecimal() and isinstance(value, dict) and isinstance(value.get("blocks"), dict)
        }
        if valid_layers:
            payload[TRASHED_LAYERS_KEY] = valid_layers
    paid = payload.pop(PAID_BLOCKS_KEY, None)
    if isinstance(paid, dict):
        valid = {
            key: entry for key, entry in paid.items()
            if isinstance(entry, dict) and isinstance(entry.get("paid_at"), str) and entry["paid_at"]
        }
        if valid:
            payload[PAID_BLOCKS_KEY] = valid
    return payload


def _serialize_document(document: dict[str, Any], *, keep_marks: bool) -> str:
    if not keep_marks and isinstance(document.get(PAID_BLOCKS_KEY), dict):
        document = dict(document)
        document[PAID_BLOCKS_KEY] = {
            block_id: (
                {key: value for key, value in entry.items() if key != "unsaved"}
                if isinstance(entry, dict)
                else entry
            )
            for block_id, entry in document[PAID_BLOCKS_KEY].items()
        }
    return json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True)


def _save_document(username: str, task_id: str, document: dict[str, Any]) -> None:
    path = get_translation_store_path(username, task_id)
    try:
        UniversalFileHandler.write_checkpoint(path, _serialize_document(document, keep_marks=False))
    except StorageWriteError as exc:
        try:
            # Another block can have a pending reply. Preserve the local blocks that those replies replace.
            paid = document.get(PAID_BLOCKS_KEY, {})
            if any(entry.get("unsaved") for entry in paid.values()):
                local = _parse_store(UniversalFileHandler.read_local_copy, path, task_id, strict=True)
                if local is None:
                    local = empty_translation_store(document.get("file_name", ""))
                local[PAID_BLOCKS_KEY] = paid
                UniversalFileHandler.write_local_copy(path, _serialize_document(local, keep_marks=True))
        except Exception:
            logger.exception("Failed to hold paper translation replies for task %s", task_id)
        raise TranslationError("Failed to save paper translations") from exc


def _write_store_locked(
    username: str, task_id: str, store: dict[str, Any], input_lineage: dict[str, Any] | None = None,
) -> None:
    task_folder = str(Path(get_translation_store_path(username, task_id)).parent)
    if input_lineage is not None:
        store[INPUT_LINEAGE_KEY] = input_lineage
    # Until this write publishes the new version, the head still identifies the last deleted layer.
    layers = [store, *store.get(TRASHED_LAYERS_KEY, {}).values()]
    missing = [layer for layer in layers if INPUT_LINEAGE_KEY not in layer]
    if missing:
        try:
            workspace = workspace_for_task_folder(task_folder)
            head = get_artifact_store().head(workspace, "paper.translation", "translations")
            if head is not None and head.input_lineage is not None:
                for layer in missing:
                    layer[INPUT_LINEAGE_KEY] = head.input_lineage
        except Exception:
            logger.exception("Failed to read paper translation lineage for task %s", task_id)
    _save_document(username, task_id, store)
    best_effort_record(
        "paper.translation",
        lambda: record_paper_translation(
            task_folder,
            {k: v for k, v in store.items() if k not in _PRIVATE_KEYS},
            producer="user",
            input_lineage=store.get(INPUT_LINEAGE_KEY),
        ),
        task_folder=task_folder,
        task_id=task_id,
    )


def write_translation_store(username: str, task_id: str, store: dict[str, Any]) -> None:
    with locked_translation(username, task_id):
        _write_store_locked(username, task_id, store)


def _layers_for_task(item_ids: Collection[str], task_id: str) -> set[int]:
    return {layer for owner, layer in map(parse_trash_item_id, item_ids) if owner == task_id}


def hidden_layers(clerk_user_id: str, task_id: str) -> set[int]:
    return _layers_for_task(get_trash_store().trashed_ids(clerk_user_id, "translation"), task_id)


def clear_translation_trash(clerk_user_id: str, task_id: str) -> None:
    trash = get_trash_store()
    for item_id in trash.trashed_ids(clerk_user_id, "translation"):
        if parse_trash_item_id(item_id)[0] == task_id:
            trash.delete_container(clerk_user_id, "translation", item_id)


def _read_visible_locked(
    clerk_user_id: str, username: str, task_id: str, file_name: str
) -> tuple[dict[str, Any], bool]:
    raw, unsaved = _read_store(username, task_id, file_name)
    store, _ = resolve_layers(raw, hidden_layers(clerk_user_id, task_id), file_name)
    return store, unsaved


def load_visible_translations(clerk_user_id: str, username: str, task_id: str, file_name: str) -> dict[str, Any]:
    with locked_translation(username, task_id):
        return _read_visible_locked(clerk_user_id, username, task_id, file_name)[0]


def _trash_name(username: str, task_id: str, file_name: str, layer: int) -> str:
    from app.paper_reader.storage_service import get_document_metadata

    try:
        title = get_document_metadata(username, task_id).get("display_name")
    except Exception:
        logger.warning("Failed to read paper title for task %s", task_id, exc_info=True)
        title = None
    suffix = f" #{layer + 1}" if layer else ""
    return str(title or file_name or task_id)[:256 - len(suffix)] + suffix


def trash_translations(clerk_user_id: str, username: str, task_id: str, file_name: str) -> str | None:
    from app.notes import trash

    with locked_translation(username, task_id):
        store, _ = _read_visible_locked(clerk_user_id, username, task_id, file_name)
        if not visible_translations(store, file_name):
            return None
        layer = store.get(LAYER_KEY, 0)
        item_id = trash_item_id(task_id, layer)
        name = _trash_name(username, task_id, file_name, layer)
        return item_id if trash.trash_artifact(clerk_user_id, "translation", item_id, name) else None


def restore_translations(clerk_user_id: str, username: str, item_id: str) -> bool:
    """Commit both markers before projecting the restored layer into the file.

    Writing the restored document first would leave displaced blocks without a trash entry
    if the marker transaction failed. Committed markers let every reader replay the merge.
    """
    from app.notes import trash

    task_id, layer = parse_trash_item_id(item_id)
    with locked_translation(username, task_id):
        hidden = hidden_layers(clerk_user_id, task_id)
        if layer not in hidden:
            return False
        raw, _ = _read_store(username, task_id, "", strict=True)
        pending = set(map(int, raw.get(TRASHED_LAYERS_KEY, {}))) - hidden
        if pending or layer != raw.get(LAYER_KEY, 0):
            # Materialize an earlier change before this restore alters the meaning of its markers.
            store, changed = resolve_layers(raw, hidden, raw.get("file_name", ""))
            if changed:
                _save_document(username, task_id, store)
        else:
            store = raw
        if not get_trash_store().restore(clerk_user_id, "translation", item_id):
            return False
        if displaced_by(store, layer):
            current = store.get(LAYER_KEY, 0)
            displaced_id = trash_item_id(task_id, current)
            name = _trash_name(username, task_id, store.get("file_name") or "", current)
            if not trash.trash_artifact(clerk_user_id, "translation", displaced_id, name):
                raise TranslationError("Failed to preserve displaced translations")

    try:
        with locked_translation(username, task_id):
            raw, _ = _read_store(username, task_id, "", strict=True)
            store, changed = resolve_layers(raw, hidden_layers(clerk_user_id, task_id), raw.get("file_name", ""))
            if changed:
                _write_store_locked(username, task_id, store)
    except Exception:
        logger.exception("Failed to save restored translations for task %s", task_id)
    return True


def _document_after_purge(username: str, task_id: str, hidden: set[int], layer: int) -> dict[str, Any] | None:
    # A damaged document restores nothing, so it must not keep its trash entry forever.
    raw, _ = _read_store(username, task_id, "")
    store, _ = resolve_layers(raw, hidden, raw.get("file_name", ""))
    layers = store.pop(TRASHED_LAYERS_KEY, {})
    layers.pop(str(layer), None)
    if layers:
        store[TRASHED_LAYERS_KEY] = layers
    return store if store["blocks"] or layers else None


def purge_trashed_translations(clerk_user_id: str, username: str, item_id: str) -> bool:
    from app.vibe_study.artifacts import ArtifactError

    task_id, layer = parse_trash_item_id(item_id)
    with locked_translation(username, task_id):
        hidden = hidden_layers(clerk_user_id, task_id)
        if layer not in hidden:
            return False
        try:
            store = _document_after_purge(username, task_id, hidden, layer)
            if store is not None:
                _save_document(username, task_id, store)
            elif not delete_translation_store(username, task_id):
                raise ArtifactError("Failed to delete the paper translation")
        except (TranslationError, StorageReadError) as exc:
            raise ArtifactError("Failed to purge the paper translation") from exc
        return get_trash_store().delete_container(clerk_user_id, "translation", item_id)


def trashed_translation_bytes(clerk_user_id: str, username: str, item_id: str) -> int:
    from app.notes.trash import _file_bytes

    task_id, layer = parse_trash_item_id(item_id)
    with locked_translation(username, task_id):
        hidden = hidden_layers(clerk_user_id, task_id)
        if layer not in hidden:
            return 0
        before = _file_bytes(get_translation_store_path(username, task_id))
        store = _document_after_purge(username, task_id, hidden, layer)
        after = len(_serialize_document(store, keep_marks=False).encode("utf-8")) if store is not None else 0
        return max(0, before - after)


def rewound_document(
    username: str, task_id: str, content: str, input_lineage: dict[str, Any] | list[Any] | None,
) -> str:
    """Replace only visible blocks while the projection lock protects the current document."""
    document = json.loads(content)
    raw, _ = _read_store(username, task_id, "", strict=True)
    hidden = _layers_for_task(get_trash_store().trashed_ids_of_owner(username, "translation"), task_id)
    current, _ = resolve_layers(raw, hidden, raw.get("file_name", ""))
    for key in _PRIVATE_KEYS:
        document.pop(key, None)
        if key != INPUT_LINEAGE_KEY and key in current:
            document[key] = current[key]
    if input_lineage is not None:
        document[INPUT_LINEAGE_KEY] = input_lineage
    return _serialize_document(document, keep_marks=False)


@dataclass(frozen=True)
class PaperTranslations:
    clerk_user_id: str
    username: str
    task_id: str
    file_name: str
    input_lineage: dict[str, Any] | None = None

    @contextmanager
    def locked(self) -> Iterator[None]:
        with locked_translation(self.username, self.task_id):
            yield

    def save(self, document: dict[str, Any]) -> None:
        _save_document(self.username, self.task_id, document)

    def publish(self, store: dict[str, Any]) -> None:
        _write_store_locked(self.username, self.task_id, store, self.input_lineage)

    def load(self) -> tuple[dict[str, Any], bool]:
        """Visible store and locally staged replies under the caller's translation lock."""
        if not translation_source_exists(self.username, self.task_id):
            raise TranslationNotFoundError("Paper not found")
        return _read_visible_locked(self.clerk_user_id, self.username, self.task_id, self.file_name)

    def load_block(self, block_id: str) -> tuple[dict[str, Any], Any]:
        store, _unsaved = self.load()
        if store.get("file_name") and store.get("file_name") != self.file_name:
            raise TranslationNotFoundError("Translation block not found")
        blocks = store.get("blocks")
        if not isinstance(blocks, dict) or block_id not in blocks:
            raise TranslationNotFoundError("Translation block not found")
        return store, blocks[block_id]


def paper_upload_instance(username: str, task_id: str) -> str | None:
    """The upload's `created_at` marker; None when the paper metadata is gone, StorageReadError when unreadable."""
    from app.paper_reader.storage_service import (
        PaperReaderRemotePersistenceError,
        PaperReaderStorageError,
        get_document_metadata,
    )

    try:
        metadata = get_document_metadata(username, task_id)
    except FileNotFoundError:
        return None
    except StorageReadError:
        raise
    except PaperReaderRemotePersistenceError as exc:
        raise StorageReadError("Could not check the paper; try again later") from exc
    except (PaperReaderStorageError, OSError, ValueError):
        return None
    created_at = metadata.get("created_at")
    return created_at if isinstance(created_at, str) else ""


def same_upload(username: str, task_id: str, upload: str | None) -> bool:
    """Whether the paper at this id still belongs to the upload recorded before the model call."""
    return paper_upload_instance(username, task_id) == upload


def trashed_staging_store(paper: PaperTranslations) -> dict[str, Any] | None:
    """Visible store when the paper is still recoverable from the trash, called under its translation lock."""
    from app.paper_reader.storage_service import paper_reader_document_files_exist

    if not paper_reader_document_files_exist(paper.username, paper.task_id, strict=True):
        return None
    trash = get_trash_store()
    if not trash.is_trashed(paper.clerk_user_id, "paper", paper.task_id):
        return None
    if not any(
        item.kind == "paper" and item.id == paper.task_id
        for item in trash.list_items(paper.clerk_user_id)
    ):
        # A claimed or expired entry can no longer be restored, so a late reply has no owner.
        return None
    return _read_visible_locked(paper.clerk_user_id, paper.username, paper.task_id, paper.file_name)[0]


def require_stored_block(clerk_user_id: str, username: str, task_id: str, file_name: str, block_id: str) -> None:
    with locked_translation(username, task_id):
        PaperTranslations(clerk_user_id, username, task_id, file_name).load_block(block_id)


def with_paid_reply(
    document: dict[str, Any], target_language: str, block_id: str, source_hash: str,
    translated_text: str, marks: dict[str, Any] | None = None,
) -> dict[str, Any]:
    paid = dict(document.get(PAID_BLOCKS_KEY) or {})
    entry = {
        "source_hash": source_hash,
        "translated_text": translated_text,
        "target_language": target_language,
        "paid_at": timestamp(),
        "unsaved": True,
    }
    paid[block_id] = {**entry, **(marks or {})}
    return {**document, PAID_BLOCKS_KEY: paid}


def remove_delivered_replies(store: dict[str, Any], placed_ids: set[str]) -> None:
    """Another batch may have staged a different input for this ID while we were translating."""
    paid = store.get(PAID_BLOCKS_KEY) or {}
    for block_id in placed_ids:
        entry = paid.get(block_id)
        if not isinstance(entry, dict):
            continue
        block = store["blocks"][block_id]
        if "replaces" in entry or is_translation_cache_fresh(entry, block["source_hash"], block["target_language"]):
            del paid[block_id]
    if not paid:
        store.pop(PAID_BLOCKS_KEY, None)


def hold_replies(
    paper: PaperTranslations, target_language: str, block_id: str, source_hash: str, translated_text: str,
    marks: dict[str, Any] | None = None,
) -> None:
    """Keep a paid reply on this machine after a failure that left it unplaced; a retry reuses it.

    Only the local copy is written: the stored file may be unreadable or unwritable at this point.
    """
    try:
        with locked_translation(paper.username, paper.task_id):
            path = get_translation_store_path(paper.username, paper.task_id)
            local = _parse_store(UniversalFileHandler.read_local_copy, path, paper.task_id)
            document = with_paid_reply(
                local or empty_translation_store(paper.file_name, target_language),
                target_language, block_id, source_hash, translated_text, marks,
            )
            UniversalFileHandler.write_local_copy(
                path, json.dumps(document, ensure_ascii=False, indent=2, sort_keys=True)
            )
    except Exception:
        # The failure that brought us here stays the answer.
        logger.error("Failed to hold paid translation replies for task %s", paper.task_id, exc_info=True)


def visible_translations(
    store: dict[str, Any], file_name: str, target_language: str | None = None, *,
    requested: Collection[str] = (), failed: Collection[str] = (),
) -> dict[str, str]:
    blocks = store.get("blocks") if isinstance(store, dict) else None
    if not isinstance(blocks, dict) or (store.get("file_name") and store.get("file_name") != file_name):
        return {}

    translations: dict[str, str] = {}
    for block_id, block in blocks.items():
        if not isinstance(block_id, str) or not isinstance(block, dict) or block_id in failed:
            continue
        if (
            target_language is not None and block_id not in requested
            and translation_language(block, store.get("target_language")) != target_language
        ):
            continue
        translated_text = block.get("translated_text")
        if isinstance(translated_text, str) and translated_text.strip():
            translations[block_id] = translated_text.strip()
    return translations


def switches_language(stored: dict[str, Any], target_language: str) -> bool:
    return bool(stored.get("blocks") and translation_language(stored) != target_language)


def block_version(block: object) -> str:
    version = block.get("updated_at") if isinstance(block, dict) else None
    return version if isinstance(version, str) else ""


def block_revision(store: dict[str, Any], key: str) -> tuple[str, tuple[Any, ...]]:
    # Legacy blocks may share a timestamp or have none, even when a restore changes their content.
    block = store["blocks"][key]
    return block_version(block), block_content(block, store)


def stored_block(
    stored: dict[str, Any],
    *,
    block_id: str,
    source_hash: str,
    target_language: str,
) -> SavedResult:
    cached = stored["blocks"].get(block_id)
    paid = (stored.get(PAID_BLOCKS_KEY) or {}).get(block_id)
    if (
        not isinstance(paid, dict)
        or paid.get("target_language") != target_language
        or paid.get("source_hash") != source_hash
        or ("replaces" in paid and not _replacement_matches(stored, block_id, paid["replaces"]))
    ):
        paid = {}
    fresh = is_translation_cache_fresh(
        cached, source_hash, target_language, stored.get("target_language")
    )
    return SavedResult(
        value=cached["translated_text"] if fresh else None,
        version=block_version(cached) if block_id in stored["blocks"] else None,
        paid=paid if paid.get("translated_text") is not None else None,
        # A deleted target makes its matching reply the first translation in this layer.
        paid_replaces=paid.get("replaces") if cached is not None else None,
    )


def is_translation_cache_fresh(
    cached: object, source_hash: str, target_language: str, store_language: object = None
) -> bool:
    return (
        isinstance(cached, dict)
        and cached.get("source_hash") == source_hash
        and translation_language(cached, store_language) == target_language
        and isinstance(cached.get("translated_text"), str)
        and bool(cached["translated_text"].strip())
    )
