"""The paper parse price revision agrees with its Data API SQL twin; the head schema matches the ORM model."""

from __future__ import annotations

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
REVISION = "a4b5c6d7e8f9"
PREVIOUS_REVISION = "f1a2b3c4d5e6"
SQL_FILE = BACKEND / "app" / "persistence" / "sql" / "0038_paper_parse_price.sql"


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


def _columns(url: str) -> dict[str, dict]:
    scratch = create_engine(url)
    try:
        return {column["name"]: column for column in inspect(scratch).get_columns("platform_provider_config")}
    finally:
        scratch.dispose()


def test_revision_adds_and_drops_the_price_column(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    assert "paper_parse_price_per_page" not in _columns(fresh_database_url)

    command.upgrade(config, REVISION)
    columns = _columns(fresh_database_url)
    assert columns["paper_parse_price_per_page"]["nullable"] is True
    assert "DOUBLE PRECISION" in str(columns["paper_parse_price_per_page"]["type"]).upper()

    command.downgrade(config, PREVIOUS_REVISION)
    assert "paper_parse_price_per_page" not in _columns(fresh_database_url)


def test_revision_matches_the_orm_models(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection), SQLModel.metadata)
    finally:
        scratch.dispose()

    assert [d for d in differences if "platform_provider_config" in str(d)] == []


def test_sql_migration_matches_the_revision_and_is_idempotent(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, REVISION)
    expected = {
        name: (str(column["type"]), column["nullable"])
        for name, column in _columns(fresh_database_url).items()
    }
    command.downgrade(config, PREVIOUS_REVISION)

    statements = [part for part in SQL_FILE.read_text().split("-- skiplec:statement") if part.strip()]
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            for statement in statements:
                connection.execute(text(statement))
        applied = {
            name: (str(column["type"]), column["nullable"])
            for name, column in _columns(fresh_database_url).items()
        }
        with scratch.begin() as connection:
            for statement in statements:
                connection.execute(text(statement))
        reapplied = {
            name: (str(column["type"]), column["nullable"])
            for name, column in _columns(fresh_database_url).items()
        }
    finally:
        scratch.dispose()

    assert applied == expected
    assert reapplied == expected
