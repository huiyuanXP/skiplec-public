"""Queue lifecycle notifications in the transaction that changed the user's data."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from app.kernel import plugin_registry
from app.persistence import plugin_state
from app.shared.logger import get_logger

logger = get_logger(__name__)
on_published: Callable[[], None] | None = None


def subscribers(event: str) -> list[str]:
    # Until activation reveals subscriptions, retain events for delivery-time filtering.
    return [
        info.id
        for info in plugin_registry.list_plugins()
        if event in info.events or (info.status == "offline" and not info.events)
    ]


def publish(
    tx: plugin_state.Transaction, user_id: str, event: str, payload: dict[str, Any], *, plugin_id: str | None = None
) -> None:
    plugin_ids = subscribers(event)
    if plugin_id is not None:
        plugin_ids = [plugin_id] if plugin_id in plugin_ids else []
    if not plugin_ids:
        return
    plugin_state.add_events(tx, user_id, event, payload, plugin_ids)
    wake_monitor()


def wake_monitor() -> None:
    wake = on_published
    if wake is not None:
        # The monitor also polls for rows committed after it wakes up.
        try:
            wake()
        except Exception:
            logger.exception("Failed to wake the plugin event monitor")
