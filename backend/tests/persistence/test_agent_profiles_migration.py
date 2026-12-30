"""The agent-profile Alembic revision, migration data rules and `0049_agent_profiles.sql` twin."""

from __future__ import annotations

import hashlib
import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, inspect, text
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
REVISION = "a7d3c9e1f482"
PREVIOUS_REVISION = "b4e7c2d9f1a6"
SQL_FILE = BACKEND / "app" / "persistence" / "sql" / "0049_agent_profiles.sql"
TABLES = ("agent_profiles", "agent_provider_settings", "purpose_defaults")
LONG_MODEL = "m" * 130


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    name = f"test_alembic_{uuid.uuid4().hex[:10]}"
    admin = engine.execution_options(isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    url = engine.url.set(database=name).render_as_string(hide_password=False)
    monkeypatch.setattr(settings, "DATABASE_URL", url)
    try:
        yield url
    finally:
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))


def _alembic_config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(BACKEND / "alembic"))
    return config


def _statements() -> list[str]:
    return [part for part in SQL_FILE.read_text().split("-- skiplec:statement") if part.strip()]


def _profile_id(provider_id: str, model: str) -> str:
    return "migrated-" + hashlib.md5(f"{provider_id}\n{model}".encode()).hexdigest()


def _seed_defaults(url: str) -> None:
    scratch = create_engine(url)
    try:
        with scratch.begin() as connection:
            for user in ("user_a", "user_b"):
                connection.execute(
                    text(
                        "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at,"
                        " updated_at) VALUES (:user, :user, 'user', 0, now(), now())"
                    ),
                    {"user": user},
                )
            rows = [
                ("user_a", "chat", "mine", "m1"),
                ("user_a", "translation", "mine", "m1"),
                ("user_a", "note_generation", "other", "m2"),
                ("user_a", "vibe_study", "", ""),
                ("user_a", "cheatsheet", "mine", ""),
                ("user_b", "chat", "mine", "m1"),
                ("user_b", "translation", "other", LONG_MODEL),
            ]
            for user, purpose, provider_id, model in rows:
                connection.execute(
                    text(
                        "INSERT INTO purpose_defaults (clerk_user_id, purpose, provider_id, model, updated_at)"
                        " VALUES (:user, :purpose, :provider_id, :model, now())"
                    ),
                    {"user": user, "purpose": purpose, "provider_id": provider_id, "model": model},
                )
    finally:
        scratch.dispose()


def _assert_migrated(url: str) -> None:
    expected_profiles = {
        ("user_a", _profile_id("mine", "m1")): ("m1", "pi", "mine", "m1"),
        ("user_a", _profile_id("other", "m2")): ("m2", "pi", "other", "m2"),
        ("user_b", _profile_id("mine", "m1")): ("m1", "pi", "mine", "m1"),
        ("user_b", _profile_id("other", LONG_MODEL)): (LONG_MODEL[:120], "pi", "other", LONG_MODEL),
    }
    expected_defaults = {
        ("user_a", "chat"): _profile_id("mine", "m1"),
        ("user_a", "translation"): _profile_id("mine", "m1"),
        ("user_a", "note_generation"): _profile_id("other", "m2"),
        ("user_a", "vibe_study"): None,
        ("user_a", "cheatsheet"): None,
        ("user_b", "chat"): _profile_id("mine", "m1"),
        ("user_b", "translation"): _profile_id("other", LONG_MODEL),
    }
    scratch = create_engine(url)
    try:
        with scratch.connect() as connection:
            profiles = connection.execute(
                text(
                    "SELECT clerk_user_id, profile_id, name, provider_id, endpoint_id, model, mode, thinking,"
                    " system_prompt, updated_at IS NOT NULL FROM agent_profiles"
                )
            ).all()
            defaults = connection.execute(
                text("SELECT clerk_user_id, purpose, profile_id FROM purpose_defaults")
            ).all()
    finally:
        scratch.dispose()

    assert len(profiles) == len(expected_profiles)
    for row in profiles:
        assert expected_profiles[(row[0], row[1])] == (row[2], row[3], row[4], row[5])
        assert tuple(row[6:]) == ("", "", "", True)
    assert {(row[0], row[1]): row[2] for row in defaults} == expected_defaults


def test_alembic_migrates_purpose_defaults_to_profiles(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed_defaults(fresh_database_url)

    command.upgrade(config, REVISION)

    _assert_migrated(fresh_database_url)


def test_sql_migration_matches_the_alembic_data_rules_and_is_idempotent(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed_defaults(fresh_database_url)

    scratch = create_engine(fresh_database_url)
    try:
        for _ in range(2):
            with scratch.begin() as connection:
                for statement in _statements():
                    connection.execute(text(statement))
    finally:
        scratch.dispose()

    _assert_migrated(fresh_database_url)


def test_alembic_downgrade_restores_legacy_columns_from_pi_profiles(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed_defaults(fresh_database_url)
    command.upgrade(config, REVISION)

    command.downgrade(config, PREVIOUS_REVISION)

    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            rows = {
                (row[0], row[1]): (row[2], row[3])
                for row in connection.execute(
                    text("SELECT clerk_user_id, purpose, provider_id, model FROM purpose_defaults")
                )
            }
        tables = set(inspect(scratch).get_table_names())
        columns = {column["name"]: column["nullable"] for column in inspect(scratch).get_columns("purpose_defaults")}
    finally:
        scratch.dispose()

    assert rows == {
        ("user_a", "chat"): ("mine", "m1"),
        ("user_a", "translation"): ("mine", "m1"),
        ("user_a", "note_generation"): ("other", "m2"),
        ("user_a", "vibe_study"): ("", ""),
        ("user_a", "cheatsheet"): ("", ""),
        ("user_b", "chat"): ("mine", "m1"),
        ("user_b", "translation"): ("other", LONG_MODEL),
    }
    assert "agent_profiles" not in tables and "agent_provider_settings" not in tables
    assert "profile_id" not in columns
    assert columns["provider_id"] is False and columns["model"] is False


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [difference for difference in differences if any(table in str(difference) for table in TABLES)] == []


def test_deleting_a_user_cascades_profiles_provider_settings_and_defaults(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed_defaults(fresh_database_url)
    command.upgrade(config, REVISION)

    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO agent_provider_settings (clerk_user_id, provider_id, updated_at)"
                    " VALUES ('user_a', 'claude', now())"
                )
            )
            connection.execute(text("DELETE FROM auth_users WHERE clerk_user_id = 'user_a'"))
            counts = {
                table: connection.execute(
                    text(f"SELECT count(*) FROM {table} WHERE clerk_user_id = 'user_a'")
                ).scalar_one()
                for table in TABLES
            }
            remaining = {
                table: connection.execute(text(f"SELECT count(*) FROM {table}")).scalar_one()
                for table in TABLES
            }
    finally:
        scratch.dispose()

    assert counts == {table: 0 for table in TABLES}
    assert remaining["agent_profiles"] == 2
    assert remaining["agent_provider_settings"] == 0
    assert remaining["purpose_defaults"] == 2
