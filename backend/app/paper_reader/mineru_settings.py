"""MinerU credential resolution and local-edition token storage."""

from __future__ import annotations

import json
from pathlib import Path

from app.core.config import settings
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir

PAPER_READER_MINERU_SETTINGS_FILE = "paper_reader_mineru_settings.json"


def get_mineru_settings_path(username: str) -> str:
    return str(Path(get_user_app_dir(username, "settings"), PAPER_READER_MINERU_SETTINGS_FILE))


def read_local_mineru_token(username: str) -> str:
    content = UniversalFileHandler.read_file(get_mineru_settings_path(username), strict=True)
    if not content:
        return ""
    try:
        payload = json.loads(content)
    except json.JSONDecodeError:
        return ""
    if not isinstance(payload, dict):
        return ""
    token = payload.get("api_token")
    return token.strip() if isinstance(token, str) else ""


def resolve_mineru_token(username: str | None = None) -> str:
    """Read the runtime MinerU token; self-hosted mode prefers the user's saved token."""
    if settings.is_local_mode and username:
        stored = read_local_mineru_token(username)
        if stored:
            return stored
    return (settings.MINERU_API_TOKEN or "").strip()


def write_local_mineru_token(username: str, token: str) -> None:
    normalized = token.strip()
    payload = {"api_token": normalized} if normalized else {}
    content = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
    if not UniversalFileHandler.write_file(
        get_mineru_settings_path(username),
        content,
        require_s3_sync=True,
        sync_search_index=False,
    ):
        raise RuntimeError("Failed to save MinerU settings")
