"""Concurrent and failing Alembic upgrades serialize on one PostgreSQL advisory lock."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
from sqlalchemy.exc import ProgrammingError

from alembic import command
from app.core.config import settings
from app.core.db import engine

BACKEND_ROOT = Path(__file__).parents[2]
# Keep in sync with MIGRATION_ADVISORY_LOCK_KEY in backend/alembic/env.py.
LOCK_KEY = 0x534B504C454D4947
PREVIOUS_REVISION = "d6a4f8b2c7e1"
CONFLICTING_TABLE = "knowledge_suggestions"
RUNNING_UPGRADE = re.compile(r"Running upgrade\s+(.*?)\s*->\s*([0-9a-f]+)")


@pytest.fixture
def fresh_database_url():
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic migration locking uses PostgreSQL advisory locks")
    name = f"test_alembic_lock_{uuid.uuid4().hex[:10]}"
    admin = engine.execution_options(isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    url = engine.url.set(database=name).render_as_string(hide_password=False)
    try:
        yield url
    finally:
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))


def _alembic_args(*args: str) -> list[str]:
    return [sys.executable, "-m", "alembic", *args]


def _environment(database_url: str) -> dict[str, str]:
    return {**os.environ, "DATABASE_URL": database_url}


def _alembic_config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    return config


def _head_revision() -> str:
    script = ScriptDirectory.from_config(_alembic_config())
    head = script.get_current_head()
    assert head
    return head


def _revisions() -> set[str]:
    return {revision.revision for revision in ScriptDirectory.from_config(_alembic_config()).walk_revisions()}


def _wait_until(query, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if query():
            return
        time.sleep(0.05)
    pytest.fail("timed out waiting for the expected database lock state")


def test_concurrent_upgrades_run_each_revision_once(fresh_database_url, tmp_path):
    # Files take any amount of output: a full pipe would stop the upgrade that holds the lock.
    logs = [tmp_path / f"upgrade-{index}.log" for index in range(2)]
    scratch = create_engine(fresh_database_url)
    processes: list[subprocess.Popen[bytes]] = []
    try:
        with scratch.connect() as locker:
            locker.execute(text("SELECT pg_advisory_lock(:key)"), {"key": LOCK_KEY})
            processes = [
                subprocess.Popen(
                    _alembic_args("upgrade", "head"),
                    cwd=BACKEND_ROOT,
                    env=_environment(fresh_database_url),
                    stdout=log.open("w"),
                    stderr=subprocess.STDOUT,
                )
                for log in logs
            ]

            def both_waiting() -> bool:
                with scratch.connect() as connection:
                    waiting = connection.execute(
                        text(
                            "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
                            " AND database = (SELECT oid FROM pg_database WHERE datname = current_database())"
                        )
                    ).scalar_one()
                return waiting >= 2

            _wait_until(both_waiting)
            locker.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": LOCK_KEY})
    except Exception:
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.wait()
        raise
    finally:
        scratch.dispose()

    outputs = []
    for process, log in zip(processes, logs, strict=True):
        process.wait(timeout=120)
        outputs.append(log.read_text())
        assert process.returncode == 0, outputs[-1]

    combined = "".join(outputs)
    upgrades = [target for _, target in RUNNING_UPGRADE.findall(combined)]
    revisions = _revisions()
    assert len(upgrades) == len(set(upgrades))
    assert set(upgrades) == revisions
    assert len(upgrades) == len(revisions)

    head = _head_revision()
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            versions = connection.execute(text("SELECT version_num FROM alembic_version")).scalars().all()
    finally:
        scratch.dispose()
    assert versions == [head]


def test_failed_upgrade_rolls_back_and_releases_the_lock(fresh_database_url, monkeypatch):
    monkeypatch.setattr(settings, "DATABASE_URL", fresh_database_url)
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)

    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)"
                    " VALUES ('lock-user', 'lock-user', 'user', 0, now(), now())"
                )
            )
            connection.execute(text(f"CREATE TABLE {CONFLICTING_TABLE} (id TEXT PRIMARY KEY)"))

        with pytest.raises(ProgrammingError, match=f'"{CONFLICTING_TABLE}" already exists'):
            command.upgrade(config, "head")

        with scratch.connect() as connection:
            versions = connection.execute(text("SELECT version_num FROM alembic_version")).scalars().all()
            users = connection.execute(
                text("SELECT username FROM auth_users WHERE clerk_user_id = 'lock-user'")
            ).scalars().all()
        assert versions == [PREVIOUS_REVISION]
        assert users == ["lock-user"]
        with scratch.begin() as connection:
            connection.execute(text(f"DROP TABLE {CONFLICTING_TABLE}"))

        command.upgrade(config, "head")

        with scratch.connect() as connection:
            versions = connection.execute(text("SELECT version_num FROM alembic_version")).scalars().all()
            users = connection.execute(
                text("SELECT username FROM auth_users WHERE clerk_user_id = 'lock-user'")
            ).scalars().all()
    finally:
        scratch.dispose()
    assert versions == [_head_revision()]
    assert users == ["lock-user"]
