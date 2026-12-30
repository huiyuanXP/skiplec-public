"""Public installations import only explicitly addressed services as enabled."""

# ruff: noqa: F811

import pytest
from sqlalchemy import text

from alembic import command
from tests.persistence.test_user_managed_endpoints_migration import (
    REVISION,
    _endpoint,
    _profile,
    _rows,
    _user,
    config,  # noqa: F401
    db,  # noqa: F401
    fresh_database_url,  # noqa: F401
)


def test_environment_keys_wait_for_addresses(db, config, monkeypatch):
    monkeypatch.setenv("DMXAPI_API_KEY", "fake-dmx")
    monkeypatch.setenv("DMXAPI_BASE_URL", "  ")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fake-router")
    monkeypatch.setenv("CODEX2API_TOKEN", "fake-codex")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"dmxapi"}')
    with db.begin() as conn:
        _user(conn)
        _profile(conn, "saved", "openrouter")
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert {key: row.api_key for key, row in rows.items()} == {
        "dmxapi": "fake-dmx",
        "openrouter": "fake-router",
        "codexProxy": "fake-codex",
    }
    assert all(row.base_url == "" and not row.enabled for row in rows.values())
    assert [key for key, row in rows.items() if row.is_active] == ["openrouter"]
    with db.connect() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "openrouter"


def test_saved_keys_wait_for_addresses_and_a_configured_endpoint_becomes_default(db, config):
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "dmxapi", api_key="fake-own", is_active=True)
        _endpoint(conn, "custom", api_key="fake-custom")
        _endpoint(conn, "newapi", base_url="https://api.example.test/v1", api_key="fake-new", model_ids=["m"])
    command.upgrade(config, REVISION)
    rows = _rows(db)
    for name, key in (("dmxapi", "fake-own"), ("custom", "fake-custom")):
        row = rows[name]
        assert (row.api_key, row.base_url, row.enabled, row.is_active) == (key, "", False, False)
    assert rows["newapi"].is_active and rows["newapi"].enabled


def test_environment_address_and_key_are_imported_together(db, config, monkeypatch):
    monkeypatch.setenv("DMXAPI_BASE_URL", "https://www.dmxapi.cn/v1")
    monkeypatch.setenv("DMXAPI_API_KEY", "fake-env")
    with db.begin() as conn:
        _user(conn)
    command.upgrade(config, REVISION)
    row = _rows(db)["dmxapi"]
    assert (row.base_url, row.api_key) == ("https://www.dmxapi.cn/v1", "fake-env")
    assert row.enabled and row.is_active


@pytest.mark.parametrize("key", ["", "fake-own"])
def test_saved_gateway_keeps_its_own_address_and_credentials(db, config, monkeypatch, key):
    monkeypatch.setenv("DMXAPI_BASE_URL", "https://operator.example.test/v1")
    monkeypatch.setenv("DMXAPI_API_KEY", "fake-env")
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "dmxapi",
            base_url="https://gateway.example.test/v1/",
            api_key=key,
            display_name="Mine",
            model_ids=["m"],
            default_model="m",
            is_active=True,
        )
    command.upgrade(config, REVISION)
    row = _rows(db)["dmxapi"]
    assert (row.base_url, row.api_key) == ("https://gateway.example.test/v1/", key)
    assert (row.display_name, row.model_ids, row.default_model) == ("Mine", ["m"], "m")
    assert row.enabled and row.is_active


def test_custom_route_uses_the_named_environment_settings(db, config, monkeypatch):
    monkeypatch.setenv("MINE_BASE_URL", "https://mine.example.test/v1")
    monkeypatch.setenv("MINE_API_KEY", "fake-mine")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"mine"}')
    with db.begin() as conn:
        _user(conn)
        _profile(conn, "saved", "dmxapi")
    command.upgrade(config, REVISION)
    row = _rows(db)["mine"]
    assert (row.base_url, row.api_key, row.model_ids) == ("https://mine.example.test/v1", "fake-mine", ["parse"])
    assert row.enabled and row.is_active
    with db.connect() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "mine"
