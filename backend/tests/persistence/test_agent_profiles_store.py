"""Behavioral tests for the Data API agent profiles repository."""

from contextlib import contextmanager

import pytest

from app.persistence import agent_profiles
from app.persistence.agent_profiles import AgentProfilesStoreError

PROFILE_ROW = {
    "clerk_user_id": "user_smoke",
    "profile_id": "p1",
    "name": "Daily",
    "provider_id": "claude",
    "endpoint_id": "",
    "model": "sonnet",
    "mode": "plan",
    "thinking": "high",
    "system_prompt": "Be concise",
    "updated_at": "2026-12-20T00:00:00+00:00",
}

SETTINGS_ROW = {
    "clerk_user_id": "user_smoke",
    "provider_id": "claude",
    "enabled": False,
    "hidden_models": '["m1", "m2"]',
    "additional_models": ["m3"],
    "updated_at": "2026-12-20T00:00:00+00:00",
}

DEFAULT_ROW = {
    "clerk_user_id": "user_smoke",
    "purpose": "chat",
    "profile_id": "p1",
    "updated_at": "2026-12-20T00:00:00+00:00",
}


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if self.database.fail:
            raise RuntimeError("data api down")
        return list(self.database.rows)

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if self.database.fail:
            raise RuntimeError("data api down")
        return 1


class _FakeDatabase:
    def __init__(self, rows=(), fail=False):
        self.rows = rows
        self.fail = fail
        self.calls = []
        self.transactions = 0

    @contextmanager
    def transaction(self):
        self.transactions += 1
        yield _FakeTransaction(self)


def test_list_profiles_decodes_and_orders_by_name(monkeypatch):
    database = _FakeDatabase([PROFILE_ROW])
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    records = agent_profiles.list_profiles("user_smoke")

    assert len(records) == 1
    record = records[0]
    assert (record.name, record.provider_id, record.endpoint_id, record.model) == (
        "Daily",
        "claude",
        "",
        "sonnet",
    )
    assert (record.mode, record.thinking, record.system_prompt) == ("plan", "high", "Be concise")
    assert record.updated_at.year == 2026
    sql, parameters = database.calls[0]
    assert "WHERE clerk_user_id = :clerk_user_id" in sql
    assert "ORDER BY name ASC, profile_id ASC" in sql
    assert parameters == {"clerk_user_id": "user_smoke"}


def test_get_profile_returns_none_when_missing(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    assert agent_profiles.get_profile("user_smoke", "p1") is None
    sql, parameters = database.calls[0]
    assert "clerk_user_id = :clerk_user_id" in sql
    assert "profile_id = :profile_id" in sql
    assert parameters == {"clerk_user_id": "user_smoke", "profile_id": "p1"}


def test_insert_profile_writes_every_field(monkeypatch):
    database = _FakeDatabase()
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    agent_profiles.insert_profile(
        clerk_user_id="user_smoke",
        profile_id="p1",
        name="Daily",
        provider_id="claude",
        endpoint_id="",
        model="sonnet",
        mode="plan",
        thinking="high",
        system_prompt="Be concise",
    )

    sql, parameters = database.calls[0]
    assert "INSERT INTO agent_profiles" in sql
    assert parameters == {
        "clerk_user_id": "user_smoke",
        "profile_id": "p1",
        "name": "Daily",
        "provider_id": "claude",
        "endpoint_id": "",
        "model": "sonnet",
        "mode": "plan",
        "thinking": "high",
        "system_prompt": "Be concise",
    }


@pytest.mark.parametrize(("rows", "expected"), [([{"profile_id": "p1"}], True), ([], False)])
def test_update_profile_reports_whether_a_row_matched(monkeypatch, rows, expected):
    database = _FakeDatabase(rows)
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    updated = agent_profiles.update_profile(
        clerk_user_id="user_smoke",
        profile_id="p1",
        name="Daily",
        provider_id="claude",
        endpoint_id="",
        model="sonnet",
        mode="plan",
        thinking="high",
        system_prompt="Be concise",
    )

    assert updated is expected
    sql, parameters = database.calls[0]
    assert "UPDATE agent_profiles" in sql
    assert "WHERE clerk_user_id = :clerk_user_id" in sql
    assert "AND profile_id = :profile_id" in sql
    assert "RETURNING profile_id" in sql
    assert parameters["clerk_user_id"] == "user_smoke"
    assert parameters["profile_id"] == "p1"


@pytest.mark.parametrize(("rows", "expected"), [([{"profile_id": "p1"}], True), ([], False)])
def test_delete_profile_clears_references_and_deletes_in_one_transaction(monkeypatch, rows, expected):
    database = _FakeDatabase(rows)
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    deleted = agent_profiles.delete_profile("user_smoke", "p1")

    assert deleted is expected
    assert database.transactions == 1
    assert len(database.calls) == 2
    clear_sql, clear_params = database.calls[0]
    assert "UPDATE purpose_defaults" in clear_sql
    assert "SET profile_id = NULL" in clear_sql
    assert "clerk_user_id = :clerk_user_id" in clear_sql
    assert "profile_id = :profile_id" in clear_sql
    assert clear_params == {"clerk_user_id": "user_smoke", "profile_id": "p1"}
    delete_sql, delete_params = database.calls[1]
    assert "DELETE FROM agent_profiles" in delete_sql
    assert "clerk_user_id = :clerk_user_id" in delete_sql
    assert "profile_id = :profile_id" in delete_sql
    assert "RETURNING profile_id" in delete_sql
    assert delete_params == {"clerk_user_id": "user_smoke", "profile_id": "p1"}


def test_list_provider_settings_decodes_json_columns(monkeypatch):
    database = _FakeDatabase([SETTINGS_ROW])
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    records = agent_profiles.list_provider_settings("user_smoke")

    assert len(records) == 1
    record = records[0]
    assert (record.provider_id, record.enabled) == ("claude", False)
    assert record.hidden_models == ["m1", "m2"]
    assert record.additional_models == ["m3"]
    sql, parameters = database.calls[0]
    assert "WHERE clerk_user_id = :clerk_user_id" in sql
    assert parameters == {"clerk_user_id": "user_smoke"}


def test_save_provider_settings_upserts_json_parameters(monkeypatch):
    database = _FakeDatabase()
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    agent_profiles.save_provider_settings(
        clerk_user_id="user_smoke",
        provider_id="claude",
        enabled=False,
        hidden_models=["m1", "m2"],
        additional_models=["m3"],
    )

    sql, parameters = database.calls[0]
    assert "INSERT INTO agent_provider_settings" in sql
    assert "CAST(:hidden_models AS jsonb)" in sql
    assert "CAST(:additional_models AS jsonb)" in sql
    assert "ON CONFLICT (clerk_user_id, provider_id) DO UPDATE" in sql
    assert "enabled = EXCLUDED.enabled" in sql
    assert parameters == {
        "clerk_user_id": "user_smoke",
        "provider_id": "claude",
        "enabled": False,
        "hidden_models": '["m1","m2"]',
        "additional_models": '["m3"]',
    }


def test_list_purpose_defaults_keeps_null_profile(monkeypatch):
    database = _FakeDatabase([DEFAULT_ROW, {**DEFAULT_ROW, "purpose": "translation", "profile_id": None}])
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    records = agent_profiles.list_purpose_defaults("user_smoke")

    assert [(record.purpose, record.profile_id) for record in records] == [
        ("chat", "p1"),
        ("translation", None),
    ]
    sql, parameters = database.calls[0]
    assert "WHERE clerk_user_id = :clerk_user_id" in sql
    assert "ORDER BY purpose ASC" in sql
    assert parameters == {"clerk_user_id": "user_smoke"}


@pytest.mark.parametrize("profile_id", ["p1", None])
def test_save_purpose_default_upserts(monkeypatch, profile_id):
    database = _FakeDatabase()
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    agent_profiles.save_purpose_default("user_smoke", "chat", profile_id)

    sql, parameters = database.calls[0]
    assert "INSERT INTO purpose_defaults" in sql
    assert "ON CONFLICT (clerk_user_id, purpose) DO UPDATE" in sql
    assert "SET profile_id = EXCLUDED.profile_id" in sql
    assert parameters == {
        "clerk_user_id": "user_smoke",
        "purpose": "chat",
        "profile_id": profile_id,
    }


def test_seed_purpose_default_ignores_existing_rows(monkeypatch):
    database = _FakeDatabase()
    monkeypatch.setattr(agent_profiles, "_database", lambda: database)

    agent_profiles.seed_purpose_default("user_smoke", "translation", "p1")

    sql, parameters = database.calls[0]
    assert "INSERT INTO purpose_defaults" in sql
    assert "ON CONFLICT (clerk_user_id, purpose) DO NOTHING" in sql
    assert parameters == {
        "clerk_user_id": "user_smoke",
        "purpose": "translation",
        "profile_id": "p1",
    }


def _call_profiles():
    return [
        lambda: agent_profiles.list_profiles("user"),
        lambda: agent_profiles.get_profile("user", "p1"),
        lambda: agent_profiles.insert_profile(
            clerk_user_id="user",
            profile_id="p1",
            name="n",
            provider_id="claude",
            endpoint_id="",
            model="m",
            mode="",
            thinking="",
            system_prompt="",
        ),
        lambda: agent_profiles.update_profile(
            clerk_user_id="user",
            profile_id="p1",
            name="n",
            provider_id="claude",
            endpoint_id="",
            model="m",
            mode="",
            thinking="",
            system_prompt="",
        ),
        lambda: agent_profiles.delete_profile("user", "p1"),
        lambda: agent_profiles.list_provider_settings("user"),
        lambda: agent_profiles.save_provider_settings(
            clerk_user_id="user",
            provider_id="claude",
            enabled=True,
            hidden_models=[],
            additional_models=[],
        ),
        lambda: agent_profiles.list_purpose_defaults("user"),
        lambda: agent_profiles.save_purpose_default("user", "chat", None),
        lambda: agent_profiles.seed_purpose_default("user", "chat", None),
    ]


@pytest.mark.parametrize("call", _call_profiles())
def test_repository_wraps_database_failures(monkeypatch, call):
    monkeypatch.setattr(agent_profiles, "_database", lambda: _FakeDatabase(fail=True))

    with pytest.raises(AgentProfilesStoreError, match="failed"):
        call()
