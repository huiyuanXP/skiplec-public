"""Paid attempt outcomes on both persistence backends."""

from __future__ import annotations

import hashlib
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import delete, event
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import PaidAttemptRow, PaidReplyRow
from app.persistence import paid_attempts
from app.persistence.sql_transaction import SqlTransaction


class _DataApiAdapter:
    @contextmanager
    def transaction(self):
        with engine.begin() as connection:
            @event.listens_for(connection, "before_execute")
            def check_parameters(conn, clauseelement, multiparams, params, execution_options):
                assert params.keys() == clauseelement.compile().params.keys()

            yield SqlTransaction(connection)


@pytest.fixture(params=["sqlalchemy", "data_api"])
def backend(request, monkeypatch):
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", request.param)
    if request.param == "data_api":
        if engine.dialect.name != "postgresql":
            pytest.skip("The Data API SQL is exercised on PostgreSQL")
        monkeypatch.setattr(paid_attempts, "_database", lambda: _DataApiAdapter())
    return request.param


def _attempt(name: str) -> str:
    return f"test-attempt:{name}:{uuid4().hex}"


def test_read_missing_and_start_clears_previous_failure(backend):
    attempt = _attempt("start")
    assert paid_attempts.read_attempt(attempt) is None

    first_id = paid_attempts.start_attempt(attempt)
    created = paid_attempts.read_attempt(attempt)
    assert created is not None
    assert created.attempt_key == hashlib.sha256(attempt.encode("utf-8")).hexdigest()
    assert created.attempt_id == first_id
    assert (created.failure, created.outcome) == (None, None)

    assert paid_attempts.record_outcome(attempt, first_id, "rejected", "truncated")
    failed = paid_attempts.read_attempt(attempt)
    assert failed is not None
    assert (failed.failure, failed.outcome) == ("truncated", "rejected")

    second_id = paid_attempts.start_attempt(attempt)
    restarted = paid_attempts.read_attempt(attempt)
    assert restarted is not None
    assert restarted.attempt_id == second_id != first_id
    assert (restarted.failure, restarted.outcome) == (None, None)
    assert paid_attempts.record_outcome(attempt, second_id, "succeeded")
    completed = paid_attempts.read_attempt(attempt)
    assert completed is not None
    assert (completed.failure, completed.outcome) == (None, "succeeded")


def test_record_outcome_and_clear_verify_the_attempt_id(backend):
    attempt = _attempt("guard")
    attempt_id = paid_attempts.start_attempt(attempt)

    assert not paid_attempts.record_outcome(attempt, "other", "rejected", "stale")
    unchanged = paid_attempts.read_attempt(attempt)
    assert unchanged is not None
    assert (unchanged.failure, unchanged.outcome) == (None, None)

    assert paid_attempts.record_outcome(attempt, attempt_id, "failed", "upstream failed")
    assert not paid_attempts.clear_attempt(attempt, "other")
    still_failed = paid_attempts.read_attempt(attempt)
    assert still_failed is not None
    assert (still_failed.failure, still_failed.outcome) == ("upstream failed", "failed")

    assert paid_attempts.clear_attempt(attempt, attempt_id)
    assert paid_attempts.read_attempt(attempt) is None

    explicit_id = paid_attempts.start_attempt(attempt, "daemon-run-1")
    kept = paid_attempts.read_attempt(attempt)
    assert explicit_id == "daemon-run-1"
    assert kept is not None and kept.attempt_id == "daemon-run-1"
    assert paid_attempts.clear_attempt(attempt, "daemon-run-1")
    assert paid_attempts.read_attempt(attempt) is None


def test_start_removes_rows_older_than_one_day(backend):
    now = datetime.now(UTC).replace(tzinfo=None)
    stale_attempt = _attempt("stale")
    fresh_attempt = _attempt("fresh")
    stale_key = paid_attempts.attempt_key_for(stale_attempt)
    fresh_key = paid_attempts.attempt_key_for(fresh_attempt)
    with Session(engine) as session:
        session.add(
            PaidAttemptRow(
                attempt_key=stale_key,
                attempt_id="stale",
                failure="old",
                outcome="rejected",
                started_at=now - timedelta(days=2),
            )
        )
        session.add(
            PaidAttemptRow(
                attempt_key=fresh_key,
                attempt_id="fresh",
                failure=None,
                outcome="succeeded",
                started_at=now - timedelta(hours=1),
            )
        )
        session.commit()
    try:
        paid_attempts.start_attempt(_attempt("cleanup"))
        assert paid_attempts.read_attempt(stale_attempt) is None
        kept = paid_attempts.read_attempt(fresh_attempt)
        assert kept is not None and kept.attempt_id == "fresh"
    finally:
        with Session(engine) as session:
            session.execute(
                delete(PaidAttemptRow).where(
                    PaidAttemptRow.attempt_key.in_([stale_key, fresh_key])  # type: ignore[union-attr]
                )
            )
            session.commit()


def test_replies_read_keep_overwrite_and_forget(backend):
    attempt = _attempt("replies")
    other = _attempt("other")
    assert paid_attempts.read_replies(attempt) == {}

    paid_attempts.keep_reply(attempt, "first", "甲")
    paid_attempts.keep_reply(attempt, "second", "乙")
    paid_attempts.keep_reply(other, "third", "丙")
    assert paid_attempts.read_replies(attempt) == {"first": "甲", "second": "乙"}

    paid_attempts.keep_reply(attempt, "first", "甲改")
    assert paid_attempts.read_replies(attempt) == {"first": "甲改", "second": "乙"}

    paid_attempts.forget_replies(attempt)
    assert paid_attempts.read_replies(attempt) == {}
    assert paid_attempts.read_replies(other) == {"third": "丙"}

    paid_attempts.forget_replies(other)


def test_keep_reply_removes_rows_older_than_one_day(backend):
    now = datetime.now(UTC).replace(tzinfo=None)
    stale_attempt = _attempt("stale-reply")
    fresh_attempt = _attempt("fresh-reply")
    target_attempt = _attempt("keep-reply")
    stale_key = paid_attempts.attempt_key_for(stale_attempt)
    fresh_key = paid_attempts.attempt_key_for(fresh_attempt)
    with Session(engine) as session:
        session.add(
            PaidReplyRow(
                attempt_key=stale_key,
                fingerprint="stale",
                reply="old",
                created_at=now - timedelta(days=2),
            )
        )
        session.add(
            PaidReplyRow(
                attempt_key=fresh_key,
                fingerprint="fresh",
                reply="kept",
                created_at=now - timedelta(hours=1),
            )
        )
        session.commit()
    try:
        paid_attempts.keep_reply(target_attempt, "target", "new")
        assert paid_attempts.read_replies(stale_attempt) == {}
        assert paid_attempts.read_replies(fresh_attempt) == {"fresh": "kept"}
        assert paid_attempts.read_replies(target_attempt) == {"target": "new"}
    finally:
        with Session(engine) as session:
            rows = session.exec(
                select(PaidReplyRow).where(
                    PaidReplyRow.attempt_key.in_([stale_key, fresh_key])  # type: ignore[union-attr]
                )
            ).all()
            for row in rows:
                session.delete(row)
            session.commit()
        paid_attempts.forget_replies(target_attempt)
