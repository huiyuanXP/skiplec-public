"""Upgrade transcription settings from the old environment configuration on a real database."""

import json

import pytest
from sqlalchemy import create_engine, inspect, text

from alembic import command
from tests.persistence.test_provider_enabled_order_migration import (  # noqa: F401
    _alembic_config,
    fresh_database_url,
)

PREVIOUS = "a4f8c2e6b9d1"
REVISION = "b4d8f2a6c1e3"
ENV = ("STT_PROVIDER", "MISTRAL_API_KEY", "MISTRAL_BASE_URL", "MISTRAL_STT_MODEL")
COLUMNS = (
    "clerk_user_id",
    "endpoint_id",
    "model",
    "language",
    "chunk_seconds",
    "parallel",
    "timestamps",
    "updated_at",
)


@pytest.fixture
def config():
    return _alembic_config()


@pytest.fixture
def db(config, fresh_database_url, monkeypatch):  # noqa: F811
    for key in ENV:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("APP_MODE", "local")
    command.upgrade(config, PREVIOUS)
    scratch = create_engine(fresh_database_url)
    try:
        yield scratch
    finally:
        scratch.dispose()


def _user(conn, user="u"):
    conn.execute(
        text("""
        INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)
        VALUES (:user, :user, 'user', 0, now(), now())
    """),
        {"user": user},
    )


def _endpoint(conn, endpoint, user="u", **fields):
    values = dict(
        driver="openai_chat",
        display_name=endpoint,
        base_url="",
        models_url="",
        api_key="",
        default_model="",
        model_ids=None,
        is_active=False,
        enabled=True,
        sort_order=None,
        deleted_at=None,
    )
    values.update(fields)
    if values["model_ids"] is not None:
        values["model_ids"] = json.dumps(values["model_ids"])
    conn.execute(
        text("""
        INSERT INTO llm_provider_configs
          (id, clerk_user_id, provider_id, display_name, driver, base_url, models_url, api_key,
           default_model, model_ids, is_active, enabled, sort_order, deleted_at, created_at, updated_at)
        VALUES (:id, :user, :endpoint, :display_name, :driver, :base_url, :models_url, :api_key,
                :default_model, CAST(:model_ids AS jsonb), :is_active, :enabled, :sort_order,
                CAST(:deleted_at AS timestamp), now(), now())
    """),
        {**values, "id": f"{user}-{endpoint}", "user": user, "endpoint": endpoint},
    )


def _settings(db, user="u"):
    with db.connect() as conn:
        row = conn.execute(
            text("SELECT * FROM transcription_settings WHERE clerk_user_id = :user"), {"user": user}
        ).mappings().first()
        return dict(row) if row is not None else None


def _endpoints(db, user="u"):
    with db.connect() as conn:
        rows = conn.execute(
            text("SELECT * FROM llm_provider_configs WHERE clerk_user_id = :user ORDER BY created_at, id"),
            {"user": user},
        ).mappings()
        return {row["provider_id"]: dict(row) for row in rows}


def test_mistral_environment_creates_an_endpoint_with_defaults(db, config, monkeypatch):
    monkeypatch.setenv("STT_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fake-mistral-key")
    with db.begin() as conn:
        _user(conn)

    command.upgrade(config, "head")

    rows = _endpoints(db)
    endpoint = rows["mistral-stt"]
    assert (endpoint["display_name"], endpoint["base_url"], endpoint["default_model"]) == (
        "Mistral",
        "https://api.mistral.ai/v1",
        "voxtral-mini-latest",
    )
    assert (endpoint["driver"], endpoint["enabled"], endpoint["is_active"]) == (
        "openai_chat",
        True,
        False,
    )
    assert endpoint["model_ids"] == ["voxtral-mini-latest"]
    settings = _settings(db)
    assert (settings["endpoint_id"], settings["model"], settings["language"]) == (
        "mistral-stt",
        "voxtral-mini-latest",
        "",
    )
    assert (settings["chunk_seconds"], settings["parallel"], settings["timestamps"]) == (None, None, None)


def test_mistral_references_an_existing_endpoint(db, config, monkeypatch):
    monkeypatch.setenv("STT_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fake-mistral-key")
    monkeypatch.setenv("MISTRAL_BASE_URL", "https://mistral.example/v1/")
    monkeypatch.setenv("MISTRAL_STT_MODEL", "voxtral-custom")
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "saved-mistral",
            base_url="https://mistral.example/v1",
            api_key="fake-mistral-key",
        )
    before = _endpoints(db)

    command.upgrade(config, "head")

    assert _endpoints(db) == before
    settings = _settings(db)
    assert (settings["endpoint_id"], settings["model"]) == ("saved-mistral", "voxtral-custom")


def test_mistral_creates_a_distinct_endpoint_for_a_different_key(db, config, monkeypatch):
    monkeypatch.setenv("STT_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fake-mistral-key")
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "mistral-stt",
            display_name="Mistral",
            base_url="https://api.mistral.ai",
            api_key="fake-other-key",
        )
    before = _endpoints(db)

    command.upgrade(config, "head")

    rows = _endpoints(db)
    assert rows["mistral-stt"] == before["mistral-stt"]
    assert rows["mistral-stt-2"]["display_name"] == "Mistral 2"
    assert rows["mistral-stt-2"]["api_key"] == "fake-mistral-key"
    assert _settings(db)["endpoint_id"] == "mistral-stt-2"


def test_mistral_without_key_leaves_table_empty(db, config, monkeypatch):
    monkeypatch.setenv("STT_PROVIDER", "mistral")
    with db.begin() as conn:
        _user(conn)

    command.upgrade(config, "head")

    assert _settings(db) is None
    assert _endpoints(db) == {}


def test_hosted_mode_only_creates_the_table(db, config, monkeypatch):
    monkeypatch.setenv("APP_MODE", "clerk")
    monkeypatch.setenv("STT_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fake-mistral-key")
    _assert_hosted_table_only(db, config)


def _assert_hosted_table_only(db, config):
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "mine", base_url="https://other.example/v1", api_key="fake-key")
    before = _endpoints(db)

    command.upgrade(config, "head")

    with db.connect() as conn:
        assert [column["name"] for column in inspect(db).get_columns("transcription_settings")] == list(COLUMNS)
        assert conn.scalar(text("SELECT count(*) FROM transcription_settings")) == 0
    assert _endpoints(db) == before
