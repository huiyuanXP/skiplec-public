"""Behavioral tests for the Data API note-share repository."""

from contextlib import contextmanager
from datetime import datetime

from app.persistence import note_shares

ROW = {
    "token": "example",
    "visit_count": 0,
    "source_task_id": "task-1",
    "owner_clerk_user_id": "user_smoke",
    "is_active": True,
    "expires_at": "2026-08-25T00:00:00+00:00",
    "created_at": "2026-08-18T00:00:00+00:00",
    "updated_at": "2026-08-18T00:00:00+00:00",
}


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return list(self.database.rows)


class _FakeDatabase:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)


def test_get_share_parses_row(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_shares, "_database", lambda: database)

    share = note_shares.get_share("task-1")

    assert share is not None
    assert share.source_task_id == "task-1"
    assert share.owner_clerk_user_id == "user_smoke"
    assert share.is_active is True
    assert share.expires_at == datetime(2026, 8, 25)
    assert "source_task_id = :source_task_id" in database.calls[0][0]


def test_get_share_missing_returns_none(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(note_shares, "_database", lambda: database)

    assert note_shares.get_share("missing") is None


def test_upsert_share_uses_utc_and_duration(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_shares, "_database", lambda: database)
    params = {"task": "task-1", "owner": "user_smoke", "days": 7, "token": "example"}
    share, = note_shares.query_shares(note_shares.UPSERT_SQL, params)
    assert share.source_task_id == "task-1"
    sql, parameters = database.calls[0]
    assert "INSERT INTO note_shares" in sql
    assert parameters["days"] == 7
    assert datetime.fromisoformat(parameters["now"]).utcoffset().total_seconds() == 0


def test_deactivate_share_returns_updated_row(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_shares, "_database", lambda: database)

    share = note_shares.deactivate_share("task-1")

    assert share is not None
    assert "SET is_active = false" in database.calls[0][0]


def test_share_revoke_and_deactivate_use_app_utc_timestamp(monkeypatch):
    from datetime import timedelta, timezone

    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_shares, "_database", lambda: database)
    before = datetime.now(timezone.utc)

    note_shares.deactivate_share("task-1")
    note_shares.query_shares(
        note_shares.REVOKE_SQL,
        {"owner": "user_smoke", "task": "task-1", "token": "example"},
    )
    after = datetime.now(timezone.utc)

    assert len(database.calls) == 2
    for sql, parameters in database.calls:
        assert "CURRENT_TIMESTAMP" not in sql
        assert "updated_at = CAST(:now AS TIMESTAMPTZ)" in sql
        bound = datetime.fromisoformat(parameters["now"])
        assert bound.utcoffset() == timedelta(0)
        assert before <= bound <= after


def test_share_migrations_backfill_once():
    from pathlib import Path
    from runpy import run_path

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import text

    from app.core.db import engine

    root = Path(__file__).resolve().parents[2]
    upgrade = run_path(str(root / "alembic/versions/a9b8c7d6e5f4_share_tokens.py"))["upgrade"]
    sql = (root / "app/persistence/sql/0027_share_tokens.sql").read_text()
    for alembic in (True, False):
        with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
            conn.execute(text("CREATE TEMP TABLE note_shares (id int) ON COMMIT DROP"))
            conn.execute(text("INSERT INTO note_shares VALUES (1), (2)"))
            snapshots = []
            for _ in range(2):
                if alembic:
                    upgrade()
                else:
                    for statement in sql.split("-- skiplec:statement")[1:]:
                        conn.execute(text(statement))
                snapshots.append(conn.execute(text("SELECT token, visit_count FROM note_shares ORDER BY id")).all())
            assert snapshots[0] == snapshots[1]
            assert len({token for token, count in snapshots[0] if len(token) >= 43 and count == 0}) == 2


def test_share_repository_wraps_database_errors(monkeypatch):
    import pytest

    def unavailable():
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(note_shares, "_database", unavailable)
    for operation, args in (
        (note_shares.by_token, ("token",)),
        (note_shares.query_shares, (note_shares.LIST_SQL, {"owner": "alice"})),
        (note_shares.record_visit, ("token",)),
    ):
        with pytest.raises(note_shares.NoteShareError) as error:
            operation(*args)
        assert isinstance(error.value.__cause__, RuntimeError)


def test_query_preserves_data_api_unavailable_error(monkeypatch):
    import pytest

    from app.persistence.data_api import DataApiUnavailableError

    def unavailable():
        raise DataApiUnavailableError("database remained unavailable")

    monkeypatch.setattr(note_shares, "_database", unavailable)
    with pytest.raises(DataApiUnavailableError, match="database remained unavailable"):
        note_shares.by_token("token")


def test_sentry_filters_public_share_credentials():
    from app.shared.sentry_filtering import sentry_before_send

    token = "AbC" * 14 + "d"
    path = f"/api/html_notes/shared/{token}/import?x=1"
    for event_type in ("error", "transaction"):
        event = {
            "type": event_type,
            "exception": {"values": [{
                "value": f"[parameters: {{'token': '{token}', 'share_id': '{token}'}}]",
                "stacktrace": {"frames": [{"vars": {"params": {"token": token, "token_1": token}}}]},
            }]},
            "request": {"url": "https://example.org" + path, "query_string": f"share_id={token}"},
            "spans": [{"description": "GET " + path}],
            "breadcrumbs": {"values": [{"message": f"GET /shared/{token}"}]},
        }
        clean = sentry_before_send(event, {})
        assert clean["request"]["url"] == "https://example.org/api/html_notes/shared/[token]/import?x=1"
        assert token not in str(clean)
