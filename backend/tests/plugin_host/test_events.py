"""Lifecycle events: business sources publish them, the host delivers and retries them."""

from __future__ import annotations

import importlib
import uuid
from collections.abc import Callable
from typing import Any

import pytest

from app.auth.account_deletion import purge_account
from app.auth.dependencies import CurrentUser, current_user_for_id
from app.core.config import settings
from app.core.db import engine
from app.kernel import plugin_registry
from app.kernel.operations import OperationCaller, execute_operation
from app.learning.knowledge_backend import get_knowledge_service, get_knowledge_store
from app.notes import trash, trash_store
from app.notes.course_store import get_course_store
from app.persistence.locking import named_lock
from app.plugin_host import events, host
from tests.conftest import create_user
from tests.plugin_host.conftest import make_plugin

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="plugin events run on PostgreSQL")

SAMPLE_PLUGIN = "sample-kit"
_CLEANUP = (
    ("plugin_events", "clerk_user_id"),
    ("plugin_settings", "clerk_user_id"),
    ("knowledge_changes", "clerk_user_id"),
    ("knowledge_points", "clerk_user_id"),
    ("courses", "clerk_user_id"),
    ("note_trash", "clerk_user_id"),
    ("note_search_documents", "username"),
    ("auth_users", "clerk_user_id"),
)


@pytest.fixture
def user():
    username = f"evt_{uuid.uuid4().hex[:10]}"
    clerk_user_id = create_user(username)
    current = CurrentUser(clerk_user_id=clerk_user_id, username=username, role="user", issuer=settings.CLERK_ISSUER)
    yield current
    with trash_store._transaction() as tx:
        for table, column in _CLEANUP:
            tx.execute(
                f"DELETE FROM {table} WHERE {column} = CAST(:value AS text)",
                {"value": username if column == "username" else clerk_user_id},
            )


def _event_rows(user_id: str) -> list[dict[str, Any]]:
    with trash_store._transaction() as tx:
        return tx.query(
            "SELECT id, plugin_id, event, payload, attempts, last_error, failed_at, next_attempt_at "
            "FROM plugin_events WHERE clerk_user_id = CAST(:user AS text) ORDER BY id",
            {"user": user_id},
        )


def _setting_rows(user_id: str) -> list[dict[str, Any]]:
    with trash_store._transaction() as tx:
        return tx.query(
            "SELECT plugin_id, enabled FROM plugin_settings WHERE clerk_user_id = CAST(:user AS text)",
            {"user": user_id},
        )


def _make_due(user_id: str) -> None:
    with trash_store._transaction() as tx:
        tx.execute(
            "UPDATE plugin_events SET next_attempt_at = CURRENT_TIMESTAMP - INTERVAL '1 second' "
            "WHERE clerk_user_id = CAST(:user AS text)",
            {"user": user_id},
        )


def _caller(user: CurrentUser) -> OperationCaller:
    return OperationCaller.session(user)


def _set_enabled(user: CurrentUser, enabled: bool) -> None:
    execute_operation(
        "plugin.set_enabled",
        {"plugin_id": SAMPLE_PLUGIN, "enabled": enabled},
        _caller(user),
    )


def _plugin_view(user: CurrentUser, plugin_id: str = SAMPLE_PLUGIN):
    listed = execute_operation("plugin.list", {}, _caller(user))
    return next(plugin for plugin in listed.plugins if plugin.id == plugin_id)


def _expire_note(user: CurrentUser, note_id: str) -> None:
    with trash_store._transaction() as tx:
        tx.execute(
            "UPDATE note_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '10 days' "
            "WHERE clerk_user_id = CAST(:user AS text) AND task_id = :note",
            {"user": user.clerk_user_id, "note": note_id},
        )


def _source_note_trashed(user: CurrentUser, sample: Any) -> dict[str, Any]:
    note_id = "note-trash"
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", note_id)
    return {"note_id": note_id}


def _source_note_restored(user: CurrentUser, sample: Any) -> dict[str, Any]:
    note_id = "note-restore"
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", note_id)
    assert events.deliver_due() == 1
    sample.RECEIVED.clear()
    assert trash_store.get_trash_store().restore(user.clerk_user_id, "note", note_id)
    return {"note_id": note_id}


def _source_note_purged(user: CurrentUser, sample: Any) -> dict[str, Any]:
    note_id = "note-purge"
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", note_id)
    assert events.deliver_due() == 1
    sample.RECEIVED.clear()
    _expire_note(user, note_id)
    trash.sweep_notes(user.username, user.clerk_user_id, [note_id])
    return {"note_id": note_id}


def _source_knowledge_deleted(user: CurrentUser, sample: Any) -> dict[str, Any]:
    point, _ = get_knowledge_store().create_point(
        user.clerk_user_id, term="Entropy", term_key="entropy", kind=None, definition=""
    )
    deleted, missing = get_knowledge_service().delete_points(user.clerk_user_id, [point.id])
    assert (deleted, missing) == ([point.id], [])
    return {"point_ids": [point.id]}


def _source_knowledge_merged(user: CurrentUser, sample: Any) -> dict[str, Any]:
    store = get_knowledge_store()
    target, _ = store.create_point(
        user.clerk_user_id, term="Target term", term_key="target term", kind=None, definition=""
    )
    source, _ = store.create_point(
        user.clerk_user_id, term="Source term", term_key="source term", kind=None, definition=""
    )
    assert get_knowledge_service().merge_points(user.clerk_user_id, target.id, source.id) is not None
    return {"source_id": source.id, "target_id": target.id}


def _source_course_deleted(user: CurrentUser, sample: Any) -> dict[str, Any]:
    course = get_course_store().create_course(user.clerk_user_id, "Physics")
    assert trash.trash_container(user.clerk_user_id, "course", course.id)
    return {"course_id": course.id}


def _source_plugin_disabled(user: CurrentUser, sample: Any) -> dict[str, Any]:
    _set_enabled(user, False)
    return {}


def _source_plugin_enabled(user: CurrentUser, sample: Any) -> dict[str, Any]:
    _set_enabled(user, False)
    assert events.deliver_due() == 1
    sample.RECEIVED.clear()
    _set_enabled(user, True)
    return {}


SOURCES: list[Any] = [
    pytest.param("note.trashed", _source_note_trashed, id="note-trashed"),
    pytest.param("note.restored", _source_note_restored, id="note-restored"),
    pytest.param("note.purged", _source_note_purged, id="note-purged"),
    pytest.param("knowledge.deleted", _source_knowledge_deleted, id="knowledge-deleted"),
    pytest.param("knowledge.merged", _source_knowledge_merged, id="knowledge-merged"),
    pytest.param("course.deleted", _source_course_deleted, id="course-deleted"),
    pytest.param("plugin.disabled", _source_plugin_disabled, id="plugin-disabled"),
    pytest.param("plugin.enabled", _source_plugin_enabled, id="plugin-enabled"),
]


@pytest.mark.parametrize(("event", "source"), SOURCES)
def test_each_business_source_delivers_one_event(
    plugin_host, sample, user: CurrentUser, event: str, source: Callable[[CurrentUser, Any], dict[str, Any]]
) -> None:
    payload = source(user, sample)

    assert events.deliver_due() == 1
    assert len(sample.RECEIVED) == 1
    received = sample.RECEIVED[0]
    assert received["event"] == event
    assert received["payload"] == payload
    assert received["event_id"] > 0
    assert _event_rows(user.clerk_user_id) == []


def test_account_purge_still_delivers_account_purged_and_removes_plugin_rows(
    plugin_host, sample, user: CurrentUser
) -> None:
    _set_enabled(user, False)
    assert [row["event"] for row in _event_rows(user.clerk_user_id)] == ["plugin.disabled"]

    assert purge_account(user.username) is True
    assert current_user_for_id(user.clerk_user_id) is None
    rows = _event_rows(user.clerk_user_id)
    assert [(row["plugin_id"], row["event"]) for row in rows] == [(SAMPLE_PLUGIN, "account.purged")]
    assert _setting_rows(user.clerk_user_id) == []

    assert events.deliver_due() == 1
    assert sample.RECEIVED == [
        {
            "event_id": rows[0]["id"],
            "event": "account.purged",
            "payload": {"user_id": user.clerk_user_id, "username": user.username},
        }
    ]
    assert _event_rows(user.clerk_user_id) == []
    assert _setting_rows(user.clerk_user_id) == []


def test_rolled_back_business_transaction_leaves_no_event(plugin_host, sample, user: CurrentUser) -> None:
    with pytest.raises(RuntimeError):
        with named_lock(f"plugin-event-rollback:{user.clerk_user_id}"):
            assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "rolled-back")
            raise RuntimeError("rollback")

    assert _event_rows(user.clerk_user_id) == []
    assert events.deliver_due() == 0
    assert sample.RECEIVED == []


def test_event_is_not_delivered_before_its_transaction_commits(
    plugin_host, sample, user: CurrentUser
) -> None:
    with named_lock(f"plugin-event-commit:{user.clerk_user_id}"):
        assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "uncommitted")
        assert events.deliver_due() == 0
        assert sample.RECEIVED == []

    assert events.deliver_due() == 1
    assert [(item["event"], item["payload"]) for item in sample.RECEIVED] == [
        ("note.trashed", {"note_id": "uncommitted"})
    ]


def test_no_subscriber_writes_no_row(plugin_host, sample, user: CurrentUser) -> None:
    host.stop()

    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "no-subscriber")
    assert _event_rows(user.clerk_user_id) == []
    assert events.deliver_due() == 0


def test_failed_delivery_keeps_event_and_retry_succeeds(plugin_host, sample, user: CurrentUser) -> None:
    note_id = "note-failed"
    sample.FAIL_EVENTS.add("note.trashed")
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", note_id)
    assert trash_store.get_trash_store().is_trashed(user.clerk_user_id, "note", note_id)

    assert events.deliver_due() == 1
    assert sample.RECEIVED == []
    rows = _event_rows(user.clerk_user_id)
    assert [(row["event"], row["attempts"]) for row in rows] == [("note.trashed", 1)]
    assert rows[0]["failed_at"] is None
    assert rows[0]["last_error"] == "Event delivery failed: note.trashed"

    sample.FAIL_EVENTS.discard("note.trashed")
    _make_due(user.clerk_user_id)
    assert events.deliver_due() == 1
    assert [item["event"] for item in sample.RECEIVED] == ["note.trashed"]
    assert _event_rows(user.clerk_user_id) == []


def test_repeated_failures_show_in_plugin_list_and_retry_events_requeues(
    plugin_host, sample, user: CurrentUser
) -> None:
    sample.FAIL_EVENTS.add("note.trashed")
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "note-exhausted")
    for _ in range(8):
        _make_due(user.clerk_user_id)
        assert events.deliver_due() == 1

    rows = _event_rows(user.clerk_user_id)
    assert [(row["event"], row["attempts"]) for row in rows] == [("note.trashed", 8)]
    assert rows[0]["failed_at"] is not None
    view = _plugin_view(user)
    assert view.failed_events == 1
    assert view.last_event_error == "Event delivery failed: note.trashed"
    assert sample.RECEIVED == []

    retried = execute_operation(
        "plugin.retry_events", {"plugin_id": SAMPLE_PLUGIN}, _caller(user)
    )
    assert retried.retried == 1
    rows = _event_rows(user.clerk_user_id)
    assert (rows[0]["failed_at"], rows[0]["attempts"], rows[0]["last_error"]) == (None, 0, None)

    sample.FAIL_EVENTS.discard("note.trashed")
    assert events.deliver_due() == 1
    assert [item["event"] for item in sample.RECEIVED] == ["note.trashed"]
    assert _event_rows(user.clerk_user_id) == []
    view = _plugin_view(user)
    assert (view.failed_events, view.last_event_error) == (0, None)


def test_restored_waits_while_trashed_is_retried(plugin_host, sample, user: CurrentUser) -> None:
    sample.FAIL_EVENTS.add("note.trashed")
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "ordered")
    assert trash_store.get_trash_store().restore(user.clerk_user_id, "note", "ordered")

    assert events.deliver_due() == 1
    assert sample.RECEIVED == []
    rows = _event_rows(user.clerk_user_id)
    assert [(row["event"], row["attempts"]) for row in rows] == [
        ("note.trashed", 1),
        ("note.restored", 0),
    ]

    sample.FAIL_EVENTS.discard("note.trashed")
    _make_due(user.clerk_user_id)
    assert events.deliver_due() == 2
    assert [item["event"] for item in sample.RECEIVED] == ["note.trashed", "note.restored"]


def test_disabled_plugin_skips_normal_events(plugin_host, sample, user: CurrentUser) -> None:
    _set_enabled(user, False)
    assert events.deliver_due() == 1
    assert [item["event"] for item in sample.RECEIVED] == ["plugin.disabled"]
    sample.RECEIVED.clear()

    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "note-disabled")
    assert events.deliver_due() == 1
    assert sample.RECEIVED == []
    assert _event_rows(user.clerk_user_id) == []
    assert _plugin_view(user).failed_events == 0


def _event_server(plugin_id: str, *, fail: bool) -> str:
    return f'''
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from skiplec_sdk.contributions import Contributions, EventSubscription
from skiplec_sdk.plugin import contribute

RECEIVED: list[dict] = []
server = MCPServer("{plugin_id}")

@server.tool()
def on_event(event_id: int, event: str, payload: dict) -> dict:
    """Record one delivered lifecycle event."""
    if {fail!r}:
        raise ToolError("Event delivery failed")
    RECEIVED.append({{"event_id": event_id, "event": event, "payload": payload}})
    return {{"received": len(RECEIVED)}}

contribute(server, Contributions(events=[EventSubscription(event="note.trashed", tool="on_event")]))
'''


def test_one_plugin_failure_does_not_block_another_plugin(
    plugin_host, sample, user: CurrentUser, tmp_path
) -> None:
    make_plugin(tmp_path, "failing-kit", server=_event_server("failing-kit", fail=True))
    make_plugin(tmp_path, "ok-kit", server=_event_server("ok-kit", fail=False))
    host.start(tmp_path, monitor=False)
    try:
        ok = importlib.import_module("skiplec_plugin_ok_kit")
        assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "shared-note")

        assert events.deliver_due() == 2
        assert [(item["event"], item["payload"]) for item in ok.RECEIVED] == [
            ("note.trashed", {"note_id": "shared-note"})
        ]
        rows = _event_rows(user.clerk_user_id)
        assert [(row["plugin_id"], row["failed_at"]) for row in rows] == [("failing-kit", None)]
        assert "Event delivery failed" in (rows[0]["last_error"] or "")
    finally:
        host.stop()


def _flaky_server() -> str:
    return '''
import os

from mcp.server.mcpserver import MCPServer
from skiplec_sdk.contributions import Contributions, EventSubscription
from skiplec_sdk.plugin import contribute

if os.environ.get("EVENT_PLUGIN_READY") != "1":
    raise RuntimeError("first activation fails")

RECEIVED: list[dict] = []
server = MCPServer("flaky-kit")

@server.tool()
def on_event(event_id: int, event: str, payload: dict) -> dict:
    """Record one delivered lifecycle event."""
    RECEIVED.append({"event_id": event_id, "event": event, "payload": payload})
    return {"received": len(RECEIVED)}

contribute(server, Contributions(events=[EventSubscription(event="note.trashed", tool="on_event")]))
'''


def test_events_during_failed_activation_reach_subscriptions_or_clear(
    plugin_host, sample, user: CurrentUser, tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    make_plugin(tmp_path, "flaky-kit", server=_flaky_server())
    monkeypatch.delenv("EVENT_PLUGIN_READY", raising=False)
    host.start(tmp_path, monitor=False)
    info = plugin_registry.get_plugin("flaky-kit")
    assert info is not None and (info.status, dict(info.events)) == ("offline", {})

    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "during-failure")
    assert trash_store.get_trash_store().restore(user.clerk_user_id, "note", "during-failure")
    assert [(row["event"], row["plugin_id"]) for row in _event_rows(user.clerk_user_id)] == [
        ("note.trashed", "flaky-kit"),
        ("note.restored", "flaky-kit"),
    ]

    monkeypatch.setenv("EVENT_PLUGIN_READY", "1")
    host.ensure_ready("flaky-kit")
    info = plugin_registry.get_plugin("flaky-kit")
    assert info is not None and (info.status, dict(info.events)) == ("ready", {"note.trashed": "on_event"})

    assert events.deliver_due() == 2
    flaky = importlib.import_module("skiplec_plugin_flaky_kit")
    assert [(item["event"], item["payload"]) for item in flaky.RECEIVED] == [
        ("note.trashed", {"note_id": "during-failure"})
    ]
    assert _event_rows(user.clerk_user_id) == []
    view = _plugin_view(user, "flaky-kit")
    assert (view.failed_events, view.last_event_error) == (0, None)


def test_stopped_host_leaves_leased_event_for_redelivery(
    plugin_host, sample, user: CurrentUser
) -> None:
    assert trash_store.get_trash_store().trash(user.clerk_user_id, "note", "leased")
    calls = 0

    def should_stop() -> bool:
        nonlocal calls
        calls += 1
        return calls > 1

    assert events.deliver_due(should_stop=should_stop) == 1
    assert sample.RECEIVED == []
    rows = _event_rows(user.clerk_user_id)
    assert [(row["event"], row["attempts"]) for row in rows] == [("note.trashed", 1)]
    assert (rows[0]["failed_at"], rows[0]["last_error"]) == (None, None)

    _make_due(user.clerk_user_id)
    assert events.deliver_due() == 1
    assert [item["event"] for item in sample.RECEIVED] == ["note.trashed"]
    assert _event_rows(user.clerk_user_id) == []
