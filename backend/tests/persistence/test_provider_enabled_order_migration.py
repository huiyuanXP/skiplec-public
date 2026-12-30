"""The provider enabled/order Alembic revision keeps existing rows enabled."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, text
from sqlmodel import SQLModel

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
REVISION = "a8b9c0d1e2f3"
PREVIOUS_REVISION = "a2b3c4d5e6f7"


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


def test_existing_rows_stay_enabled_after_the_revision(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)"
                    " VALUES ('u', 'u', 'user', 0, now(), now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO llm_provider_configs (id, clerk_user_id, provider_id, display_name, driver, base_url,"
                    " models_url, api_key, default_model, is_active, created_at, updated_at)"
                    " VALUES ('r1', 'u', 'mine', 'Mine', 'dmxapi', '', '', '', '', false, now(), now())"
                )
            )
        command.upgrade(config, REVISION)
        with scratch.connect() as connection:
            row = connection.execute(text("SELECT enabled, sort_order FROM llm_provider_configs")).one()
    finally:
        scratch.dispose()

    assert (row.enabled, row.sort_order) == (True, None)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if "llm_provider_configs" in str(d)] == []
