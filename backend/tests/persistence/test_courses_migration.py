"""Alembic revision for courses applies on a fresh database and behaves as the models expect."""

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import make_url

from alembic import command
from app.core.config import settings
from tests.persistence.test_knowledge_points_migration import _alembic_config
from tests.worker_isolation import worker_name

FRESH_DATABASE = worker_name("test_courses_alembic")


@pytest.fixture
def fresh_database():
    base = make_url(settings.DATABASE_URL)
    admin = create_engine(base.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {FRESH_DATABASE} WITH (FORCE)"))
        connection.execute(text(f"CREATE DATABASE {FRESH_DATABASE}"))
    url = base.set(database=FRESH_DATABASE)
    yield url.render_as_string(hide_password=False)
    with admin.connect() as connection:
        connection.execute(text(f"DROP DATABASE IF EXISTS {FRESH_DATABASE} WITH (FORCE)"))
    admin.dispose()


def test_upgrade_creates_course_schema_and_downgrade_removes_it(fresh_database, monkeypatch):
    monkeypatch.setattr(settings, "DATABASE_URL", fresh_database)
    command.upgrade(_alembic_config(), "head")
    engine = create_engine(fresh_database)
    inspector = inspect(engine)
    assert {"courses", "course_prerequisites"} <= set(inspector.get_table_names())
    assert "course_id" in {c["name"] for c in inspector.get_columns("note_folders")}
    assert "course_id" in {c["name"] for c in inspector.get_columns("task_jobs")}

    with engine.begin() as connection:
        connection.execute(text("INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) VALUES ('u', 'u', 'user', 0, now(), now())"))
        connection.execute(text("INSERT INTO courses (id, clerk_user_id, name, sort_order, created_at, updated_at) VALUES ('c1', 'u', 'C1', 0, now(), now()), ('c2', 'u', 'C2', 1, now(), now())"))
        connection.execute(text("INSERT INTO course_prerequisites (course_id, prerequisite_id, created_at) VALUES ('c2', 'c1', now())"))
        connection.execute(text("INSERT INTO task_jobs (id, clerk_user_id, type, status, course_id, note_sort_order, model, original_filename, progress, created_at, updated_at) VALUES ('t1', 'u', 'note', 'completed', 'c1', 0, '', '', 0, now(), now())"))

    with pytest.raises(Exception, match="ck_course_prerequisites_no_self_loop"), engine.begin() as connection:
        connection.execute(text("INSERT INTO course_prerequisites (course_id, prerequisite_id, created_at) VALUES ('c1', 'c1', now())"))

    with engine.begin() as connection:
        connection.execute(text("DELETE FROM courses WHERE id = 'c1'"))
        assert connection.execute(text("SELECT course_id FROM task_jobs WHERE id = 't1'")).scalar() is None
        assert connection.execute(text("SELECT count(*) FROM course_prerequisites")).scalar() == 0

    engine.dispose()
    command.downgrade(_alembic_config(), "b8c9d0e1f2a3")
    engine = create_engine(fresh_database)
    inspector = inspect(engine)
    assert "courses" not in inspector.get_table_names()
    assert "course_id" not in {c["name"] for c in inspector.get_columns("task_jobs")}
    engine.dispose()
