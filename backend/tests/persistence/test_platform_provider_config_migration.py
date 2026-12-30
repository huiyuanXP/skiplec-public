"""The platform provider config row round-trips through the migrated table."""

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
PREVIOUS_REVISION = "b7c8d9e0f1a2"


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


def test_the_row_round_trips_through_the_table(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO platform_provider_config (id, driver, base_url, models_url, api_key,"
                    " default_model, model_ids, updated_at)"
                    " VALUES (1, 'dmxapi', 'https://api.example.com/v1', '', 'sk-key', 'm1',"
                    ' \'["m1", "m2"]\', now())'
                )
            )
            row = connection.execute(
                text("SELECT driver, base_url, api_key, model_ids FROM platform_provider_config WHERE id = 1")
            ).one()
            connection.execute(text("DELETE FROM platform_provider_config WHERE id = 1"))
            remaining = connection.execute(text("SELECT count(*) FROM platform_provider_config")).one()
    finally:
        scratch.dispose()

    assert (row.driver, row.base_url, row.api_key, tuple(row.model_ids)) == (
        "dmxapi",
        "https://api.example.com/v1",
        "sk-key",
        ("m1", "m2"),
    )
    assert remaining[0] == 0


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if "platform_provider_config" in str(d)] == []
