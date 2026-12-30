import json
import os
from pathlib import Path
from typing import Any

from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.user_paths import get_user_app_dir

from .settings_schemas import PaperReaderTranslationOptions

logger = get_logger(__name__)

PAPER_READER_SETTINGS_FILE = "paper_reader_translation_settings.json"
TRANSLATION_OPTIONS_MIGRATION_KEY = "mineru_non_translatable_default_reset"


def get_translation_settings_path(username: str) -> str:
    return str(Path(get_user_app_dir(username, "settings"), PAPER_READER_SETTINGS_FILE))


def _settings_lock_name(username: str) -> str:
    return f"paper-reader-settings:{username}"


def _raw_settings(username: str) -> dict[str, Any]:
    path = get_translation_settings_path(username)
    try:
        content = UniversalFileHandler.read_file(path, strict=True)
    except StorageReadError:
        raise
    except Exception as exc:
        raise StorageReadError(f"Could not read {os.path.basename(path)}; try again later") from exc
    if not content:
        return {}
    try:
        payload = json.loads(content)
    except json.JSONDecodeError:
        return {}
    return payload if isinstance(payload, dict) else {}


def read_legacy_translation_model(username: str) -> tuple[str, str] | None:
    """Provider and model stored alongside translation options in the user settings file, if any."""
    payload = _raw_settings(username)
    provider = payload.get("provider")
    model = payload.get("model")
    if not isinstance(provider, str) or not isinstance(model, str):
        return None
    provider, model = provider.strip(), model.strip()
    if not provider or not model:
        return None
    return provider, model


def _write_settings_payload(username: str, payload: dict[str, Any]) -> bool:
    content = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
    return UniversalFileHandler.write_file(
        get_translation_settings_path(username), content, require_s3_sync=True, sync_search_index=False
    )


def _needs_legacy_default_reset(raw: dict[str, Any]) -> bool:
    return (
        raw.get(TRANSLATION_OPTIONS_MIGRATION_KEY) is not True
        and raw.get("translate_mineru_non_translatable_text") is True
    )


def _validated_options(raw: dict[str, Any]) -> PaperReaderTranslationOptions:
    try:
        return PaperReaderTranslationOptions.model_validate(raw)
    except ValueError:
        return PaperReaderTranslationOptions()


def read_translation_options(username: str) -> PaperReaderTranslationOptions:
    """Read translation options, persisting the one-time legacy reset under the settings lock."""
    with named_lock(_settings_lock_name(username)):
        raw = _raw_settings(username)
        reset_legacy_default = _needs_legacy_default_reset(raw)
        if reset_legacy_default:
            raw = {
                **raw,
                "translate_mineru_non_translatable_text": False,
                TRANSLATION_OPTIONS_MIGRATION_KEY: True,
            }
        options = _validated_options(raw)
        if reset_legacy_default and not _write_settings_payload(username, raw):
            logger.warning("Failed to persist paper reader translation settings migration")
        return options


def write_translation_options(
    username: str,
    options: PaperReaderTranslationOptions,
) -> PaperReaderTranslationOptions:
    """Merge submitted fields into stored options under the settings lock and return all options."""
    with named_lock(_settings_lock_name(username)):
        raw = _raw_settings(username)
        if _needs_legacy_default_reset(raw):
            raw = {**raw, "translate_mineru_non_translatable_text": False}
        stored = _validated_options(raw)
        updates = options.model_dump(exclude_unset=True)
        merged = PaperReaderTranslationOptions.model_validate({**stored.model_dump(), **updates})
        payload = merged.model_dump()
        payload[TRANSLATION_OPTIONS_MIGRATION_KEY] = True
        if not _write_settings_payload(username, payload):
            raise StorageWriteError("Could not save paper translation settings; try again later")
        return merged
