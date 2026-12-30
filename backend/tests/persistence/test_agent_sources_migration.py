"""The agent-source task migration rewrites legacy bare provider names on both backends."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, text

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]
REVISION = "a4f8c2e6b9d1"
PREVIOUS_REVISION = "c7e9a1b3d5f8"
SQL_FILE = BACKEND / "app/persistence/sql/0061_agent_sources.sql"


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    import uuid

    name = f"test_agent_sources_{uuid.uuid4().hex[:10]}"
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
    return [part.strip() for part in SQL_FILE.read_text(encoding="utf-8").split("-- skiplec:statement") if part.strip()]


def _seed(url: str) -> None:
    scratch = create_engine(url)
    try:
        with scratch.begin() as connection:
            for user in ("u", "v", "w"):
                connection.execute(
                    text(
                        "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                        "VALUES (:user, :user, 'user', 0, now(), now())"
                    ),
                    {"user": user},
                )
            for endpoint_id, user, name, deleted in (
                ("e-v", "v", "claude", False),
                ("e-w", "w", "codex", False),
                ("e-deleted", "d", "claude", True),
            ):
                if user == "d":
                    connection.execute(
                        text(
                            "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                            "VALUES ('d', 'd', 'user', 0, now(), now())"
                        )
                    )
                connection.execute(
                    text(
                        "INSERT INTO llm_provider_configs "
                        "(id, clerk_user_id, provider_id, display_name, driver, base_url, models_url, api_key, "
                        "default_model, is_active, created_at, updated_at, deleted_at) "
                        "VALUES (:id, :user, :name, :name, 'openai_chat', '', '', '', '', false, now(), now(), "
                        "CASE WHEN :deleted THEN now() ELSE NULL END)"
                    ),
                    {"id": endpoint_id, "user": user, "name": name, "deleted": deleted},
                )
            tasks = [
                ("t1", "u", "note_generation", {"outline_review": {"provider": "claude", "language": "zh"}}, {"outline_review": {"provider": "agent:claude", "language": "zh"}}),
                ("t2", "u", "note_generation", {"note_selection": {"provider": "codex", "model": "m"}}, {"note_selection": {"provider": "agent:codex", "model": "m"}}),
                ("t3", "u", "note_enrichment", {"workflow": {"provider": "claude", "model": "m"}}, {"workflow": {"provider": "agent:claude", "model": "m"}}),
                ("t4", "u", "note_enrichment", {"workflow": {"provider": "custom-endpoint"}}, {"workflow": {"provider": "custom-endpoint"}}),
                (
                    "t5",
                    "u",
                    "note_generation",
                    {"outline_review": {"provider": "claude"}, "note_selection": {"provider": "codex"}},
                    {"outline_review": {"provider": "agent:claude"}, "note_selection": {"provider": "agent:codex"}},
                ),
                ("t6", "u", "note_enrichment", {"workflow": {"provider": "agent:claude"}}, {"workflow": {"provider": "agent:claude"}}),
                ("t7", "u", "note_enrichment", None, None),
                ("t8", "u", "slides", {"workflow": {"provider": "claude"}}, {"workflow": {"provider": "claude"}}),
                ("t9", "u", "note_generation", {"workflow": {"provider": "claude"}}, {"workflow": {"provider": "claude"}}),
                ("t10", "u", "note_enrichment", {"outline_review": {"provider": "claude"}}, {"outline_review": {"provider": "claude"}}),
                ("t11", "v", "note_generation", {"outline_review": {"provider": "claude"}, "note_selection": {"provider": "codex"}}, {"outline_review": {"provider": "claude"}, "note_selection": {"provider": "agent:codex"}}),
                ("t12", "w", "note_enrichment", {"workflow": {"provider": "codex"}}, {"workflow": {"provider": "codex"}}),
                ("t13", "w", "note_enrichment", {"workflow": {"provider": "claude"}}, {"workflow": {"provider": "agent:claude"}}),
                ("t14", "d", "note_generation", {"outline_review": {"provider": "claude"}}, {"outline_review": {"provider": "claude"}}),
            ]
            for task_id, user, kind, before, _ in tasks:
                connection.execute(
                    text(
                        "INSERT INTO task_jobs (id, clerk_user_id, type, status, model, original_filename, progress, result, "
                        "created_at, updated_at) VALUES (:id, :user, :kind, 'completed', '', 'source', 0, "
                        "CAST(:result AS jsonb), now(), now())"
                    ),
                    {
                        "id": task_id,
                        "user": user,
                        "kind": kind,
                        "result": json.dumps(before) if before is not None else None,
                    },
                )
    finally:
        scratch.dispose()


def _results(url: str) -> dict[str, object]:
    scratch = create_engine(url)
    try:
        with scratch.connect() as connection:
            rows = connection.execute(text("SELECT id, result FROM task_jobs ORDER BY id")).all()
            return {row.id: row.result for row in rows}
    finally:
        scratch.dispose()


def _expected() -> dict[str, object]:
    return {
        "t1": {"outline_review": {"provider": "agent:claude", "language": "zh"}},
        "t2": {"note_selection": {"provider": "agent:codex", "model": "m"}},
        "t3": {"workflow": {"provider": "agent:claude", "model": "m"}},
        "t4": {"workflow": {"provider": "custom-endpoint"}},
        "t5": {"outline_review": {"provider": "agent:claude"}, "note_selection": {"provider": "agent:codex"}},
        "t6": {"workflow": {"provider": "agent:claude"}},
        "t7": None,
        "t8": {"workflow": {"provider": "claude"}},
        "t9": {"workflow": {"provider": "claude"}},
        "t10": {"outline_review": {"provider": "claude"}},
        "t11": {"outline_review": {"provider": "claude"}, "note_selection": {"provider": "agent:codex"}},
        "t12": {"workflow": {"provider": "codex"}},
        "t13": {"workflow": {"provider": "agent:claude"}},
        "t14": {"outline_review": {"provider": "claude"}},
    }


def test_upgrade_and_downgrade_rewrite_only_legacy_agent_fields(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    _seed(fresh_database_url)

    command.upgrade(config, REVISION)
    assert _results(fresh_database_url) == _expected()

    # Applying the packaged statements again changes nothing.
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            for statement in _statements():
                connection.execute(text(statement))
    finally:
        scratch.dispose()
    assert _results(fresh_database_url) == _expected()

    command.downgrade(config, PREVIOUS_REVISION)
    downgraded = _results(fresh_database_url)
    assert downgraded["t1"]["outline_review"]["provider"] == "claude"
    assert downgraded["t2"]["note_selection"]["provider"] == "codex"
    assert downgraded["t3"]["workflow"]["provider"] == "claude"
    assert downgraded["t5"]["outline_review"]["provider"] == "claude"
    assert downgraded["t5"]["note_selection"]["provider"] == "codex"
    assert downgraded["t4"] == {"workflow": {"provider": "custom-endpoint"}}
    assert downgraded["t11"]["outline_review"]["provider"] == "claude"
    assert downgraded["t11"]["note_selection"]["provider"] == "codex"
    assert downgraded["t13"]["workflow"]["provider"] == "claude"
    assert downgraded["t14"]["outline_review"]["provider"] == "claude"


def test_sql_twin_matches_the_revision_and_is_idempotent(fresh_database_url):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    command.upgrade(config, REVISION)
    command.downgrade(config, PREVIOUS_REVISION)
    _seed(fresh_database_url)

    scratch = create_engine(fresh_database_url)
    try:
        for _ in range(2):
            with scratch.begin() as connection:
                for statement in _statements():
                    connection.execute(text(statement))
    finally:
        scratch.dispose()

    assert _results(fresh_database_url) == _expected()
