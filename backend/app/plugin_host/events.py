"""Deliver committed lifecycle events from the host monitor."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from time import monotonic

from app.auth.dependencies import current_user_for_id
from app.core.config import settings
from app.kernel import plugin_registry
from app.kernel.operations import OperationCaller, OperationError
from app.kernel.retention import RETENTION_DAYS
from app.notes.trash_store import _transaction
from app.persistence import plugin_state
from app.shared.logger import get_logger

logger = get_logger(__name__)
_next_purge = 0.0


def _deliver(
    event: plugin_state.PluginEvent, info: plugin_registry.PluginInfo, should_stop: Callable[[], bool] | None = None
) -> None:
    from app.plugin_host import host

    tool = info.events.get(event.event)
    if tool is None:
        return

    # Looking up a local session would recreate the synthetic account during cleanup.
    local_purge = event.event == "account.purged" and settings.is_local_mode
    user = None if local_purge else current_user_for_id(event.clerk_user_id)
    if user is None and event.event != "account.purged":
        return
    if event.event not in {"plugin.disabled", "plugin.enabled", "account.purged"}:
        if not plugin_registry.enabled(event.clerk_user_id, event.plugin_id):
            return
    caller = OperationCaller.session(user) if user is not None and event.event != "plugin.disabled" else None
    host.invoke(
        event.plugin_id,
        tool,
        {"event_id": event.id, "event": event.event, "payload": event.payload},
        caller,
        read_only=False,
        timeout=60,
        should_stop=should_stop,
    )


def _process(
    event: plugin_state.PluginEvent, info: plugin_registry.PluginInfo, should_stop: Callable[[], bool] | None
) -> None:
    try:
        _deliver(event, info, should_stop)
    except Exception as exc:
        delay = None if event.attempts >= 8 else min(3600, 30 * 2 ** (event.attempts - 1))
        message = str(exc.detail) if isinstance(exc, OperationError) else str(exc)
        error = (message or type(exc).__name__)[:500]
        with _transaction(independent=True) as tx:
            plugin_state.fail_event(tx, event.id, error, retry_seconds=delay)
    else:
        with _transaction(independent=True) as tx:
            plugin_state.finish_event(tx, event.id)


def deliver_due(*, limit: int = 50, should_stop: Callable[[], bool] | None = None) -> int:
    """Return the number claimed, counting skipped and failed attempts against the limit."""
    global _next_purge
    now = monotonic()
    if now >= _next_purge:
        _next_purge = now + 3600
        with _transaction(independent=True) as tx:
            plugin_state.purge_failed(tx, days=RETENTION_DAYS)

    claimed = 0
    while claimed < limit and not (should_stop and should_stop()):
        ready = {info.id: info for info in plugin_registry.list_plugins() if info.status == "ready"}
        if not ready:
            break
        # A separate transaction sees committed rows even when a caller holds a named lock.
        # Lease only the next call so a slow tool cannot exhaust another event's lease.
        with _transaction(independent=True) as tx:
            events = plugin_state.claim_events(tx, list(ready), limit=1, lease_seconds=120)
        if not events:
            break
        event = events[0]
        claimed += 1
        if should_stop and should_stop():
            break
        try:
            _process(event, ready[event.plugin_id], should_stop)
        except asyncio.CancelledError:
            # An interrupted tool leaves the event leased for redelivery.
            if should_stop and should_stop():
                break
            raise
        except Exception:
            # A failed acknowledgement leaves the event available after the lease.
            logger.exception("Failed to record delivery of plugin event %s for %s", event.id, event.plugin_id)
    return claimed
