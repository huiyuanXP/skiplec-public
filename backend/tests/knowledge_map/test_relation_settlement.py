"""A relation search settles once and whole on both persistence backends.

Suggestions and task completion commit together; the real gateway bills every model call and keeps
the paid reply on the task so a redelivery reuses it. The Data API side runs its real SQL on a
scratch database; the model gateway's upstream HTTP call and the runtime dispatch are the replaced
boundaries.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlmodel import Session

from app.auth import runtime as auth_runtime
from app.auth.account_store import DataApiAccountStore
from app.cheatsheet.service import Scope, ScopeType
from app.core.config import settings
from app.core.db import engine
from app.document_parsing.task_service import Task, TaskStatus, task_manager
from app.knowledge_map import relation_job, relation_tasks
from app.knowledge_map.relation_job import run_relation_extraction
from app.knowledge_map.relation_tasks import expire_lost, find_in_flight, start_search
from app.learning import relation_routes
from app.learning.knowledge_backend import get_knowledge_store
from app.learning.relation_routes import get_relation_service
from app.learning.service import KnowledgeService
from app.persistence import knowledge_points, platform_provider_config, task_jobs, token_ledger
from app.persistence.data_api import DataApiError
from tests.knowledge_map.test_relation_routes import NOTE, THREE_KINDS, dispatched, gateway  # noqa: F401
from tests.notes.data_api_scratch import scratch_database

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

SCOPE = Scope(ScopeType.NOTE, "memory")

class Backend:
    """One user with a note and its points, and the database that holds them."""

    def __init__(self, user: str, bind: Any, *, data_api: bool) -> None:
        self.user = user
        self.commit_fails = False
        self._bind = bind
        self._data_api = data_api

    def sql(self, statement: str, **parameters: Any) -> list[tuple]:
        with self._bind.begin() as connection:
            result = connection.execute(text(statement), parameters)
            return [tuple(row) for row in result] if result.returns_rows else []

    def start(self) -> str:
        return start_search(self.user, SCOPE, model="gpt-4o-mini", provider="builtin").task_id

    def task(self, task_id: str) -> Task:
        task = task_manager.get_task(task_id)
        assert task is not None
        return task

    def pending(self) -> int:
        return len(get_relation_service().suggestions(self.user, ["memory"]))

    def usage(self) -> list[tuple[str, str, str | None, str, float, bool]]:
        rows = self.sql(
            "SELECT call_id, purpose, task_id, status, amount, estimated FROM usage_events "
            "WHERE clerk_user_id = :user ORDER BY created_at, call_id",
            user=self.user,
        )
        return [(row[0], row[1], row[2], row[3], float(row[4]), bool(row[5])) for row in rows]

    def ledger(self) -> list[tuple[str, str, float]]:
        if self._data_api:
            rows = self.sql(
                "SELECT t.transaction_type, t.grant_key, t.amount FROM token_transactions t "
                "JOIN users u ON u.id = t.user_id WHERE u.clerk_subject = :user "
                "ORDER BY t.created_at, t.id",
                user=self.user,
            )
        else:
            rows = self.sql(
                "SELECT transaction_type, idempotency_key, amount FROM token_transactions "
                "WHERE clerk_user_id = :user ORDER BY id",
                user=self.user,
            )
        return [(row[0], row[1], float(row[2])) for row in rows]

    def balance(self) -> float:
        query = (
            "SELECT balance FROM users WHERE clerk_subject = :user"
            if self._data_api
            else "SELECT token_balance FROM auth_users WHERE clerk_user_id = :user"
        )
        return float(self.sql(query, user=self.user)[0][0])

    def set_balance(self, value: float) -> None:
        query = (
            "UPDATE users SET balance = :value WHERE clerk_subject = :user"
            if self._data_api
            else "UPDATE auth_users SET token_balance = :value WHERE clerk_user_id = :user"
        )
        self.sql(query, value=value, user=self.user)

    def lose_worker(self, task_id: str) -> None:
        self.sql("UPDATE task_jobs SET updated_at = updated_at - INTERVAL '1 hour' WHERE id = :id", id=task_id)


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_relation_settlement", "users, task_jobs, note_trash, knowledge_points") as database:
        yield database


def _sqlalchemy_backend(monkeypatch, user: str) -> Backend:
    backend = Backend(user, engine, data_api=False)

    class FaultySession(Session):
        def commit(self) -> None:
            if backend.commit_fails:
                raise OperationalError("COMMIT", {}, RuntimeError("connection lost"))
            super().commit()

    # The session of the relation store alone.
    monkeypatch.setattr(relation_routes, "Session", FaultySession)
    return backend


def _data_api_backend(monkeypatch, user: str, username: str, database: Any) -> Backend:
    backend = Backend(user, database._engine, data_api=True)
    database.reset()
    backend.sql(
        "INSERT INTO users (id, clerk_issuer, clerk_subject, verified_email_normalized, storage_owner_key, balance) "
        "VALUES (:id, :issuer, :user, :email, :user, 1000)",
        id=uuid.uuid4(),
        issuer=settings.CLERK_ISSUER,
        user=user,
        email=f"{username}@example.com",
    )
    backend.sql(
        "INSERT INTO platform_provider_config "
        "(id, driver, base_url, models_url, api_key, default_model, model_ids, max_output_tokens, updated_at) "
        "VALUES (1, 'openai_chat', :base_url, '', :api_key, '', CAST(:model_ids AS jsonb), 32768, CURRENT_TIMESTAMP) "
        "ON CONFLICT (id) DO UPDATE SET driver = EXCLUDED.driver, base_url = EXCLUDED.base_url, "
        "models_url = EXCLUDED.models_url, api_key = EXCLUDED.api_key, default_model = EXCLUDED.default_model, "
        "model_ids = EXCLUDED.model_ids, max_output_tokens = EXCLUDED.max_output_tokens, "
        "updated_at = CURRENT_TIMESTAMP",
        base_url="https://platform.example/v1",
        api_key="hosted-test-key",
        model_ids=json.dumps(["gpt-4o-mini", "claude-opus-5-5", "gpt-6-luna"]),
    )

    class FaultyDatabase:
        @contextmanager
        def transaction(self) -> Iterator[Any]:
            with database.transaction() as transaction:
                yield transaction
                if backend.commit_fails:
                    raise DataApiError("connection lost")

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(task_jobs, "_database", lambda: database)
    monkeypatch.setattr(token_ledger, "_database", lambda: database)
    monkeypatch.setattr(platform_provider_config, "_database", lambda: database)
    monkeypatch.setattr(knowledge_points, "default_database", FaultyDatabase)
    monkeypatch.setattr(relation_job, "get_username_by_clerk_id", lambda _user: username)
    store = DataApiAccountStore(database, initial_token_balance=Decimal(settings.INITIAL_TOKEN_BALANCE))
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: store)
    return backend


@pytest.fixture(params=["sqlalchemy", "data_api"])
def backend(request, learner) -> Iterator[Backend]:
    learner.put_note("memory", NOTE)
    user = learner.clerk_user_id
    # Undone before `learner` cleans up in the regular test database.
    with pytest.MonkeyPatch.context() as patch:
        if request.param == "sqlalchemy":
            made = _sqlalchemy_backend(patch, user)
        else:
            made = _data_api_backend(patch, user, learner.username, request.getfixturevalue("data_api_database"))
        service = KnowledgeService(get_knowledge_store())
        for term in ("TLB", "cache", "page table", "page entries"):
            service.create_point(user, term=term)
        yield made


def _run_with_failing_commit(backend, gateway, task_id: str) -> None:  # noqa: F811
    """Everything up to the model call works; the write that follows rolls back."""
    gateway.during_call = lambda: setattr(backend, "commit_fails", True)
    try:
        run_relation_extraction(task_id)
    finally:
        backend.commit_fails, gateway.during_call = False, None


def test_suggestions_and_completion_commit_together_and_the_gateway_bills_the_call(backend, gateway):  # noqa: F811
    gateway.replies = [THREE_KINDS]
    before = backend.balance()
    task_id = backend.start()

    run_relation_extraction(task_id)

    task = backend.task(task_id)
    assert (task.status, task.progress) == (TaskStatus.COMPLETED, 100)
    assert (task.result["suggested"], task.result["workflow"]["scope_id"]) == (3, "memory")
    assert task.result["total_tokens"] == 20_000
    assert task.result["paid_reply"] is None
    assert backend.pending() == 3
    usage = backend.usage()
    assert len(usage) == 1
    call_id, purpose, used_task, status, amount, estimated = usage[0]
    assert (purpose, used_task, status, estimated) == (relation_job.PURPOSE, task_id, "success", False)
    assert amount > 0
    ledger = backend.ledger()
    assert len(ledger) == 1
    assert (ledger[0][0], ledger[0][1]) == (relation_job.PURPOSE, f"gateway:{call_id}")
    assert ledger[0][2] == pytest.approx(-amount)
    assert before - backend.balance() == pytest.approx(amount)
    assert gateway.opened == [(backend.user, "builtin", "gpt-4o-mini")]
    assert gateway.attributions[-1].task_id == task_id


def test_a_failed_commit_stores_no_suggestions_and_redelivery_reuses_the_paid_reply(backend, gateway):  # noqa: F811
    gateway.replies = [THREE_KINDS]
    before = backend.balance()
    task_id = backend.start()

    _run_with_failing_commit(backend, gateway, task_id)

    task = backend.task(task_id)
    assert task.status is TaskStatus.FAILED
    assert backend.pending() == 0
    usage = backend.usage()
    assert len(usage) == 1
    assert usage[0][1:4] == (relation_job.PURPOSE, task_id, "success")
    amount = usage[0][4]
    assert amount > 0
    assert len(backend.ledger()) == 1
    assert backend.ledger()[0][1] == f"gateway:{usage[0][0]}"
    assert before - backend.balance() == pytest.approx(amount)
    assert len(gateway.calls) == 1
    assert isinstance(task.result.get("paid_reply"), dict)

    assert task_manager.reopen_task(task_id, status=TaskStatus.PROCESSING)
    run_relation_extraction(task_id)

    retried = backend.task(task_id)
    assert retried.status is TaskStatus.COMPLETED
    assert backend.pending() == 3
    assert len(gateway.calls) == 1
    assert len(backend.usage()) == 1
    assert len(backend.ledger()) == 1
    assert before - backend.balance() == pytest.approx(amount)
    assert retried.result["paid_reply"] is None
    assert retried.result["suggested"] == 3


def test_a_negative_balance_refuses_the_model_call_and_leaves_no_usage(backend, gateway):  # noqa: F811
    gateway.replies = [THREE_KINDS]
    task_id = backend.start()
    backend.set_balance(-5)

    run_relation_extraction(task_id)

    task = backend.task(task_id)
    assert task.status is TaskStatus.FAILED
    assert "Insufficient token balance" in (task.error_message or "")
    assert backend.pending() == 0
    assert backend.usage() == []
    assert backend.ledger() == []
    assert backend.balance() == -5
    assert gateway.calls == []


def test_cancelling_after_a_bad_first_reply_sends_no_correction(backend, gateway):  # noqa: F811
    gateway.replies = ['{"relations": [']
    task_id = backend.start()
    gateway.during_call = lambda: task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

    run_relation_extraction(task_id)

    task = backend.task(task_id)
    assert task.status is TaskStatus.CANCELLED
    assert task.result.get(relation_job.PAID_REPLY_KEY) is None
    assert backend.pending() == 0
    assert len(gateway.calls) == 1


def test_a_truncated_reply_is_corrected_once_and_bills_both_calls(backend, gateway):  # noqa: F811
    gateway.replies = [THREE_KINDS]
    gateway.finish_reasons = ["length", "stop"]
    task_id = backend.start()

    run_relation_extraction(task_id)

    task = backend.task(task_id)
    assert (task.status, task.result["suggested"]) == (TaskStatus.COMPLETED, 3)
    assert len(gateway.calls) == 2
    assert "cut off" in gateway.calls[1]["messages"][-1]["content"]
    assert len(backend.usage()) == 2


def test_a_queued_search_outside_the_recovery_window_cannot_charge_on_late_delivery(backend, gateway):  # noqa: F811
    task_id = backend.start()
    backend.sql(
        "UPDATE task_jobs SET created_at = created_at - INTERVAL '25 hours', "
        "updated_at = updated_at - INTERVAL '23 hours' WHERE id = :id",
        id=task_id,
    )
    retry = backend.start()
    assert retry != task_id

    run_relation_extraction(task_id)

    assert backend.task(task_id).status is TaskStatus.TIMED_OUT
    assert gateway.calls == []
    assert backend.usage() == []
    assert backend.ledger() == []


def test_a_lost_celery_search_times_out_as_soon_as_its_worker_is_gone(backend, monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    task_id = backend.start()
    task_manager.update_task_status(
        task_id,
        TaskStatus.PROCESSING,
        result={"execution": {"backend": "celery", "run_id": "relation-lost"}},
    )
    backend.lose_worker(task_id)
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(UTC) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)

    settled = expire_lost(backend.task(task_id))

    assert settled.status is TaskStatus.TIMED_OUT
    assert settled.error_message == run_liveness.LOST_RUN_MESSAGE
    assert find_in_flight(backend.user, SCOPE) is None
    assert backend.task(task_id).status is TaskStatus.TIMED_OUT


def test_a_queued_celery_search_stays_while_queued_and_expires_outside_the_recovery_window(
    backend, monkeypatch
):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    task_id = backend.start()
    task_manager.update_task_status(
        task_id,
        TaskStatus.PENDING,
        result={"execution": {"backend": "celery", "run_id": "relation-queued"}},
    )
    broker = FakeRedis()
    broker.queue("relation-queued", "default_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(UTC) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    backend.sql(
        "UPDATE task_jobs SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours', "
        "updated_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE id = :id",
        id=task_id,
    )

    still_queued = expire_lost(backend.task(task_id))

    assert still_queued.status is TaskStatus.PENDING
    assert still_queued.error_message is None
    assert backend.task(task_id).status is TaskStatus.PENDING

    backend.sql(
        "UPDATE task_jobs SET created_at = CURRENT_TIMESTAMP - INTERVAL '25 hours', "
        "updated_at = CURRENT_TIMESTAMP - INTERVAL '23 hours' WHERE id = :id",
        id=task_id,
    )
    expired = expire_lost(backend.task(task_id))

    assert expired.status is TaskStatus.TIMED_OUT
    assert expired.error_message == relation_tasks.LOST_MESSAGE
    assert backend.task(task_id).status is TaskStatus.TIMED_OUT
