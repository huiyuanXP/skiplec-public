"""Run the turn lifecycle and concurrent writes against PostgreSQL through both adapters."""

import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest.mock import Mock

import pytest
from sqlalchemy import text
from sqlmodel import Session

from app.agent_sessions import store
from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import ChatConversation
from app.notes import trash
from app.persistence import task_jobs
from app.persistence.locking import named_lock
from app.persistence.sql_transaction import SqlTransaction
from tests.conftest import create_user
from tests.persistence.test_access_tokens import DataApiAdapter


@pytest.fixture(params=["sqlalchemy", "data_api"])
def user(request, monkeypatch):
    subject = ensure_local_user().clerk_user_id
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", request.param)
    if request.param == "data_api":
        monkeypatch.setattr(task_jobs, "_database", DataApiAdapter)
        query = SqlTransaction.query

        def string_json(tx, sql, parameters=None):
            rows = query(tx, sql, parameters)
            for row in rows:
                for key, value in row.items():
                    if isinstance(value, dict):
                        row[key] = json.dumps(value)
            return rows

        monkeypatch.setattr(SqlTransaction, "query", string_json)
    yield subject
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM agent_turns"))


def _start(user, turn_id="t", session_id="s", conversation_id=None, kind="chat", **kwargs):
    return store.start(
        turn_id=turn_id,
        session_id=session_id,
        conversation_id=conversation_id,
        clerk_user_id=user,
        kind=kind,
        provider="pi",
        request={"prompt": "你好"},
        **kwargs,
    )


def _settled(user, turn_id, session_id, status, result=None, **kwargs):
    _start(user, turn_id, session_id, owner="worker", **kwargs)
    assert store.settle(turn_id, status, result, by="owner", owner="worker")


def _created_at(turn_id, seconds):
    with store.transaction() as tx:
        tx.execute(
            """UPDATE agent_turns SET created_at = CURRENT_TIMESTAMP - CAST(:age AS INTERVAL)
            WHERE id = :id""",
            {"age": f"{seconds} seconds", "id": turn_id},
        )


def _age(turn_id="t"):
    with store.transaction() as tx:
        tx.execute(
            """UPDATE agent_turns SET created_at = created_at - INTERVAL '21 seconds',
            heartbeat_at = heartbeat_at - INTERVAL '21 seconds' WHERE id = :id""",
            {"id": turn_id},
        )


def test_replay_busy_and_account_isolation(user):
    write = Mock()
    turn, created = _start(user, write=write)
    assert created and turn.active and turn.request == {"prompt": "你好"}
    assert _start(user, write=write) == (turn, False)
    with pytest.raises(PermissionError):
        _start("other", write=write)
    assert store.get("t", "other") is None
    assert store.active_turn("s", "other") is None
    with pytest.raises(store.SessionBusyError) as busy:
        _start(user, "second", write=write)
    assert busy.value.turn == store.active_turn("s", user) == turn
    write.assert_called_once()
    assert store.settle("t", "completed", {"end": True}, by="restart")
    _start(user, "second")
    assert _start(user, write=write) == (store.get("t"), False)
    write.assert_called_once()


def test_write_failure_rolls_back_both_changes(user):
    def fail(tx, turn):
        tx.execute("INSERT INTO agent_turn_events (turn_id, seq, event) VALUES (:id, 1, '{}')", {"id": turn.id})
        raise RuntimeError("write failed")

    with pytest.raises(RuntimeError, match="write failed"):
        _start(user, write=fail)
    assert store.get("t") is None
    turn, _ = _start(user)
    with pytest.raises(RuntimeError, match="write failed"):
        store.settle("t", "stopped", {}, by="user", write=fail)
    assert store.get("t") == turn
    assert store.read_events("t", 0) == []


def _race(operation, keys):
    barrier = Barrier(2)

    def run(key):
        barrier.wait(timeout=10)
        return operation(key)

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(run, keys))


@pytest.mark.parametrize("second", ["t", "second"])
def test_concurrent_start(user, second):
    write = Mock()

    def run(turn_id):
        try:
            return _start(user, turn_id, write=write)
        except store.SessionBusyError as exc:
            assert exc.turn.id != turn_id
            return exc.turn, False

    results = _race(run, ["t", second])
    assert sorted(created for _, created in results) == [False, True]
    assert results[0][0] == results[1][0] == store.active_turn("s", user)
    write.assert_called_once()


def test_concurrent_settlement_writes_once(user):
    _start(user, owner="worker")
    write = Mock()

    def run(by):
        return store.settle("t", "stopped", {"by": by}, by=by, owner="worker", write=write)

    assert sorted(_race(run, ["owner", "user"])) == [False, True]
    write.assert_called_once()
    assert write.call_args.args[1] == store.get("t")
    assert not store.settle("t", "failed", {}, by="restart")


def _assert_owner_rejected():
    assert not store.append_events("t", "worker", [(2, {"late": True})])
    assert not store.heartbeat(["t"], "worker")
    assert not store.settle("t", "completed", {}, by="owner", owner="worker")


def test_claim_and_user_stop_fence_late_writes(user):
    _start(user)
    assert store.claim("t", "worker").status == "running"
    assert store.claim("t", "other") is None
    assert not store.heartbeat(["t"], "other")
    assert not store.append_events("t", "other", [(1, {})])
    assert not store.settle("t", "completed", {}, by="owner", owner="other")
    assert store.settle("t", "stopped", {}, by="user")
    _assert_owner_rejected()
    assert store.claim("t", "worker") is None
    assert store.read_events("t", 0) == []
    assert store.get("t").status == "stopped"


@pytest.mark.parametrize("running", [True, False])
def test_expiry_recovery_and_completion(user, running):
    _start(user, owner="worker")
    if running:
        store.claim("t", "worker")
    assert not store.settle("t", "failed", {}, by="expiry")
    _age()
    assert store.get("t").stale
    assert store.expired(limit=1) == [store.get("t")]
    assert store.settle("t", "failed", {"lost": True}, by="expiry")
    lost = store.get("t")
    assert lost.lost and not lost.stale and not lost.active
    assert not store.settle("t", "failed", {}, by="expiry")
    assert _start(user) == (lost, False)
    assert store.expired() == []
    if running:
        assert store.append_events("t", "worker", [(1, {})])
    else:
        assert store.heartbeat(["t", "missing"], "worker") == {"t"}
    turn = store.get("t")
    assert turn.status == ("running" if running else "queued")
    assert turn.result is None and not turn.lost and not turn.stale
    assert store.settle("t", "completed", {"answer": 42}, by="owner", owner="worker")
    assert store.get("t").result == {"answer": 42}


def test_new_turn_finalizes_loss_even_after_it_finishes(user):
    _start(user, owner="worker")
    _age()
    assert store.settle("t", "failed", {}, by="expiry")
    _start(user, "second")
    assert not store.get("t").lost
    _assert_owner_rejected()
    assert store.settle("second", "stopped", {}, by="user")
    _assert_owner_rejected()


def test_owner_can_finish_lost_turn_directly(user):
    _start(user, owner="worker")
    _age()
    assert store.settle("t", "failed", {}, by="expiry")
    assert store.settle("t", "completed", {}, by="owner", owner="worker")
    assert not store.get("t").lost


def test_new_turn_and_revival_compete_for_one_slot(user):
    _start(user, owner="worker")
    _age()
    assert store.settle("t", "failed", {}, by="expiry")

    def compete(key):
        if key == "t":
            return bool(store.heartbeat(["t"], "worker"))
        try:
            return _start(user, key)[1]
        except store.SessionBusyError as exc:
            assert exc.turn.id == "t"
            return False

    revived, started = _race(compete, ["t", "second"])
    assert revived != started
    assert store.active_turn("s", user).id == ("t" if revived else "second")
    assert not store.get("t").lost


def test_events_replay_owner_prefix_and_conversation_cascade(user):
    with Session(engine) as session:
        session.add(ChatConversation(id="c", clerk_user_id=user))
        session.commit()
    turn, _ = _start(user, conversation_id="c", owner="a_%:1")
    _start(user, "second", "other", owner="abc:1")
    assert store.unfinished("a_%") == [turn]
    events = [(1, {"text": "你"}), (2, {"text": "好"})]
    assert store.append_events("t", "a_%:1", list(reversed(events)))
    assert store.append_events("t", "a_%:1", events)
    assert store.read_events("t", 0) == events
    assert store.read_events("t", 0, limit=1) == events[:1]
    assert store.read_events("t", 1) == events[1:]
    with store.transaction() as tx:
        tx.execute("DELETE FROM chat_conversations WHERE id = 'c'")
    assert store.get("t") is None
    assert store.read_events("t", 0) == []
    assert store.get("second") is not None


def test_cleanup_uses_strict_retention_boundaries_and_joins_transaction(user):
    with named_lock("turn-cleanup-test"):
        for key, age in (("hour", "1 hour"), ("past", "61 minutes"), ("week", "7 days"), ("old", "8 days")):
            _start(user, key, key, owner="worker")
            assert store.append_events(key, "worker", [(1, {})])
            assert store.settle(key, "completed", {}, by="owner", owner="worker")
            with store.transaction() as tx:
                tx.execute(
                    "UPDATE agent_turns SET finished_at = CURRENT_TIMESTAMP - CAST(:age AS INTERVAL) WHERE id = :id",
                    {"age": age, "id": key},
                )
        store.cleanup()
        assert store.read_events("hour", 0) == [(1, {})]
        assert store.read_events("past", 0) == []
        assert store.get("past") and store.get("week")
        assert store.get("old") is None


def test_global_purge_logs_cleanup_failure_and_returns_trash_outcome(monkeypatch):
    cleanup = Mock(side_effect=RuntimeError("cleanup failed"))
    log = Mock()
    monkeypatch.setattr(store, "cleanup", cleanup)
    monkeypatch.setattr(trash.logger, "exception", log)
    monkeypatch.setattr(trash, "get_trash_store", lambda: Mock(purge_candidates=Mock(return_value=[])))
    trash.purge_expired("one-account")
    cleanup.assert_not_called()
    assert trash.purge_expired() == trash.PurgeOutcome(purged=0, failed=0)
    cleanup.assert_called_once()
    log.assert_called_once()


def test_open_turns_lists_the_latest_open_turn_per_session(user):
    _settled(user, "shadowed-completed", "s-a", "failed")
    _settled(user, "newest-completed", "s-a", "completed")
    _settled(user, "shadowed-stopped", "s-b", "failed")
    _settled(user, "newest-stopped", "s-b", "stopped")
    _settled(user, "latest-failed", "s-c", "failed")
    _settled(user, "unsaved", "s-e", "completed", {"save_error": "disk full"})
    _settled(create_user("other"), "other-account", "s-f", "failed")
    _settled(user, "other-kind", "s-g", "failed", kind="vibe")
    _start(user, "running", "s-d", owner="worker")
    assert store.claim("running", "worker").status == "running"
    for turn_id, seconds in (
        ("shadowed-completed", 90),
        ("newest-completed", 10),
        ("shadowed-stopped", 80),
        ("newest-stopped", 20),
        ("latest-failed", 70),
        ("unsaved", 50),
        ("other-account", 60),
        ("other-kind", 40),
        ("running", 30),
    ):
        _created_at(turn_id, seconds)
    assert [turn.id for turn in store.open_turns(user, "chat")] == ["latest-failed", "unsaved", "running"]


def test_discard_removes_settled_turn_with_older_and_rejects_other_owner_or_active(user):
    _settled(user, "first", "s", "failed")
    _created_at("first", 20)
    _settled(user, "second", "s", "failed")
    _created_at("second", 10)
    assert [turn.id for turn in store.open_turns(user, "chat")] == ["second"]
    assert not store.discard("second", "other")
    assert store.get("second") is not None
    assert store.discard("second", user)
    assert store.get("first") is None and store.get("second") is None
    assert store.open_turns(user, "chat") == []
    _start(user, "running", "r", owner="worker")
    assert store.claim("running", "worker").status == "running"
    assert not store.discard("running", user)
    assert store.get("running").status == "running"
