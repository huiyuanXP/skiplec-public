"""The source-material input migration normalizes combined upload rows once on both backends."""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, text

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.persistence.migrations import _statements
from tests.learning.conftest import scratch_data_api_database

BACKEND = Path(__file__).parents[2]
SQL_DIRECTORY = BACKEND / "app" / "persistence" / "sql"
PREVIOUS_REVISION = "a4b5c6d7e8f9"
REVISION = "e1c2d3e4f5a6"
INPUTS_MIGRATION = SQL_DIRECTORY / "0039_source_material_inputs.sql"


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


def _seed_rows(connection) -> None:
    rows = {
        "combined": {
            "workflow": {"task_folder": "folder"},
            "inputs": {
                "slides_keys": ["users/u/tasks/folder/slides.pdf"],
                "recording_key": "users/u/tasks/folder/lecture.mp4",
                "subtitle_key": "users/u/tasks/folder/lecture.srt",
            },
        },
        "mixed": {
            "inputs": {
                "keys": ["users/u/tasks/folder/new.pdf"],
                "slides_keys": ["users/u/tasks/folder/old.pdf"],
                "file_key": "users/u/tasks/folder/new.mp4",
                "recording_key": "users/u/tasks/folder/old.mp4",
            }
        },
        "single": {
            "inputs": {
                "keys": ["users/u/tasks/folder/slides.pdf"],
                "selected_sources": ["slides"],
            }
        },
    }
    for row_id, result in rows.items():
        connection.execute(
            text(
                "INSERT INTO task_jobs "
                "(id, clerk_user_id, type, status, model, original_filename, progress, result, created_at, updated_at) "
                "VALUES (:id, 'user-1', 'slides', 'completed', '', '', 0, CAST(:result AS jsonb), NOW(), NOW())"
            ),
            {"id": row_id, "result": json.dumps(result)},
        )
    connection.execute(
        text(
            "INSERT INTO task_jobs "
            "(id, clerk_user_id, type, status, model, original_filename, progress, result, created_at, updated_at) "
            "VALUES ('empty', 'user-1', 'slides', 'completed', '', '', 0, NULL, NOW(), NOW())"
        )
    )


def _read_inputs(connection) -> dict[str, dict | None]:
    rows = connection.execute(text("SELECT id, result FROM task_jobs")).all()
    return {
        row.id: row.result.get("inputs") if isinstance(row.result, dict) else None
        for row in rows
    }


def _assert_normalized(inputs: dict[str, dict | None]) -> None:
    assert inputs["combined"] == {
        "keys": ["users/u/tasks/folder/slides.pdf"],
        "file_key": "users/u/tasks/folder/lecture.mp4",
        "subtitle_key": "users/u/tasks/folder/lecture.srt",
    }
    assert inputs["mixed"] == {
        "keys": ["users/u/tasks/folder/new.pdf"],
        "file_key": "users/u/tasks/folder/new.mp4",
    }
    assert inputs["single"] == {
        "keys": ["users/u/tasks/folder/slides.pdf"],
        "selected_sources": ["slides"],
    }
    assert inputs["empty"] is None


def test_data_api_material_inputs_migration_is_idempotent():
    base = (
        SQL_DIRECTORY / "0004_note_folders.sql",
        SQL_DIRECTORY / "0005_task_jobs.sql",
    )
    with scratch_data_api_database(*base) as database:
        with database._engine.begin() as connection:
            _seed_rows(connection)
            statements = _statements(INPUTS_MIGRATION.read_text(encoding="utf-8"))
            for _ in range(2):
                for statement in statements:
                    connection.execute(text(statement))
        with database._engine.connect() as connection:
            inputs = _read_inputs(connection)
    _assert_normalized(inputs)


def test_alembic_normalizes_combined_upload_inputs(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users "
                    "(clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('user-1', 'user-1', 'user', 0, NOW(), NOW())"
                )
            )
            _seed_rows(connection)
        command.upgrade(config, "head")
        with scratch.connect() as connection:
            inputs = _read_inputs(connection)
        _assert_normalized(inputs)

        command.downgrade(config, PREVIOUS_REVISION)
        with scratch.connect() as connection:
            inputs = _read_inputs(connection)
        _assert_normalized(inputs)
    finally:
        scratch.dispose()
