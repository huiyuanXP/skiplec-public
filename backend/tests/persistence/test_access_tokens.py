"""Run the Data API statements against PostgreSQL with the exact bind set."""

import hashlib
import traceback
from contextlib import contextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import event

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.core.db import engine
from app.persistence import access_tokens as store
from app.persistence.sql_transaction import SqlTransaction


class DataApiAdapter:
    @contextmanager
    def transaction(self):
        with engine.begin() as connection:

            @event.listens_for(connection, "before_execute")
            def check_parameters(conn, clauseelement, multiparams, params, execution_options):
                assert params.keys() == clauseelement.compile().params.keys()

            yield SqlTransaction(connection)


@pytest.mark.parametrize("backend", ["sqlalchemy", "data_api"])
def test_store(backend, monkeypatch):
    owner = ensure_local_user().clerk_user_id
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", backend)
    if backend == "data_api":
        if engine.dialect.name != "postgresql":
            pytest.skip("Data API SQL runs on PostgreSQL")
        monkeypatch.setattr(store, "_database", DataApiAdapter)
    now = datetime.now(UTC).replace(tzinfo=None)
    record = store.AccessToken(
        id=uuid4().hex,
        clerk_user_id=owner,
        kind="personal",
        name="Reader",
        write_tier="read",
        scopes=["notes:read"],
        created_at=now,
        expires_at=now + timedelta(days=1),
    )
    digest = hashlib.sha256(record.id.encode()).hexdigest()
    assert store.get_by_hash(digest) is None
    store.insert(record, digest)
    assert store.get_by_hash(digest) == record
    session = replace(
        record, id=uuid4().hex, kind="session", run_id="turn", workspaces=["users/a/tasks/1", "users/a/tasks/2"]
    )
    expired = replace(session, id=uuid4().hex, expires_at=now)
    for token in (session, expired):
        store.insert(token, token.id)
        assert store.get_by_hash(token.id) == token
        assert not store.revoke(owner, token.id)
    store.purge_session_tokens()
    assert store.get_by_hash(expired.id) is None
    assert store.get_by_hash(session.id) == session
    assert store.list_personal(owner) == [record]
    store.end_session_token(record.id)
    store.end_session_token(session.id)
    assert store.get_by_hash(session.id) is None
    assert store.get_by_hash(digest) == record
    assert store.list_personal("other") == []
    assert not store.revoke("other", record.id)
    with pytest.raises(store.AccessTokenStoreError) as exc:
        store.insert(record, digest)
    assert digest not in "".join(traceback.format_exception(exc.value))
    store.touch(record.id, now)
    store.touch(record.id, now + timedelta(seconds=60))
    assert store.get_by_hash(digest).last_used_at == now
    store.touch(record.id, now + timedelta(seconds=61))
    assert store.get_by_hash(digest).last_used_at == now + timedelta(seconds=61)
    assert store.revoke(owner, record.id)
    assert not store.revoke(owner, record.id)
    assert store.get_by_hash(digest).revoked_at is not None
    assert store.list_personal(owner) == []
