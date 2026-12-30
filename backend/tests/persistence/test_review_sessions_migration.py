"""The review-session Alembic revisions enforce their checks and keep review history."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND = Path(__file__).parents[2]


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


REJECTED_STATEMENTS = [
    (
        "INSERT INTO knowledge_reviews (id, point_id, clerk_user_id, grade, reviewed_at, review_step) "
        "VALUES ('r1', 'p1', 'owner', 'perfect', now(), 0)",
        {},
        "23514",
    ),
    (
        "INSERT INTO knowledge_reviews (id, point_id, clerk_user_id, grade, reviewed_at, review_step) "
        "VALUES ('r1', 'p1', 'owner', 'good', now(), -1)",
        {},
        "23514",
    ),
    (
        "UPDATE knowledge_points SET tags = :tags WHERE id = 'p1'",
        {"tags": "x" * 513},
        "23514",
    ),
    (
        "INSERT INTO knowledge_reviews (id, point_id, clerk_user_id, grade, reviewed_at, review_step) "
        "VALUES ('r1', 'missing', 'owner', 'good', now(), 0)",
        {},
        "23503",
    ),
]


def test_revisions_enforce_review_checks_and_keep_reviews_of_a_deleted_point(fresh_database_url):
    command.upgrade(_alembic_config(), "head")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
                    "VALUES ('owner', 'owner', 'user', 0, now(), now())"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO knowledge_points (id, clerk_user_id, term, term_key, kind, definition, mastery, "
                    "mastery_source, created_at, updated_at) VALUES ('p1', 'owner', 'P', 'p', 'concept', '', 0, "
                    "'computed', now(), now())"
                )
            )
        for sql, params, pgcode in REJECTED_STATEMENTS:
            with scratch.begin() as connection, pytest.raises(IntegrityError) as raised:
                connection.execute(text(sql), params)
            assert raised.value.orig.pgcode == pgcode, sql

        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO knowledge_reviews (id, point_id, clerk_user_id, grade, reviewed_at, review_step) "
                    "VALUES ('r1', 'p1', 'owner', 'good', now(), 0)"
                )
            )
            connection.execute(text("DELETE FROM knowledge_points WHERE id = 'p1'"))
            remaining = connection.execute(
                text("SELECT point_id FROM knowledge_reviews WHERE id = 'r1'")
            ).one_or_none()
    finally:
        scratch.dispose()

    assert remaining is not None
    assert remaining[0] is None
