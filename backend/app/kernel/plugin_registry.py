"""Installed plugins and per-account activation settings."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal

PLUGIN_ID = r"[a-z][a-z0-9]*(-[a-z0-9]+)*"
PluginStatus = Literal["ready", "offline", "failed"]


def valid_id(plugin_id: str) -> bool:
    return isinstance(plugin_id, str) and len(plugin_id) <= 64 and bool(re.fullmatch(PLUGIN_ID, plugin_id))


@dataclass(frozen=True)
class PluginInfo:
    id: str
    version: str = ""
    default_enabled: bool = True
    permissions: frozenset[str] = frozenset()
    text: Mapping[str, Mapping[str, str]] = field(default_factory=dict)
    status: PluginStatus = "ready"
    error: str | None = None
    events: Mapping[str, str] = field(default_factory=dict)


_plugins: dict[str, PluginInfo] = {}


def put_plugin(info: PluginInfo) -> None:
    _plugins[info.id] = info


def get_plugin(plugin_id: str) -> PluginInfo | None:
    return _plugins.get(plugin_id)


def list_plugins() -> list[PluginInfo]:
    return sorted(list(_plugins.values()), key=lambda info: info.id)


def clear_plugins() -> None:
    _plugins.clear()


def _settings(clerk_user_id: str) -> dict[str, bool]:
    # The transaction adapter imports operations during startup.
    from app.notes.trash_store import _transaction
    from app.persistence.plugin_state import saved_settings

    with _transaction() as tx:
        return saved_settings(tx, clerk_user_id)


def _enabled(info: PluginInfo, settings: dict[str, bool]) -> bool:
    return info.status != "failed" and settings.get(info.id, info.default_enabled)


def enabled(clerk_user_id: str, plugin_id: str) -> bool:
    info = get_plugin(plugin_id)
    return info is not None and _enabled(info, _settings(clerk_user_id))


def hidden(clerk_user_id: str) -> frozenset[str]:
    plugins = list(_plugins.values())
    if not plugins:
        return frozenset()
    settings = _settings(clerk_user_id)
    return frozenset(info.id for info in plugins if not _enabled(info, settings))
