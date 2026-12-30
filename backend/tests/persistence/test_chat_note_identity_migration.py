"""Workbench conversation identifiers move to their note's stable task id on both migration paths."""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text

from alembic import command
from app.core.config import settings
from app.core.db import engine
from app.notes import search_index
from app.notes.chat_identity import migrate_chat_note_ids
from app.persistence.migrations import _load_migrations
from tests.notes.data_api_scratch import scratch_database

BACKEND = Path(__file__).parents[2]
PREVIOUS_REVISION = "b9c0d1e2f3a4"
DATA_API_MIGRATIONS = {
    "0042": "chat_note_identity",
    "0043": "chat_note_conflicts",
    "0044": "namespace_paper_chat",
    "0045": "chat_alias_owner",
}
EXPECTED_NOTE_IDS = {
    "pure": "lecture",
    "exact": "lecture",
    "renamed": "lecture",
    "trashed-conv": "lecture",
    "trash-note": "trash-only",
    "index-only": "index-only-notes.md",
    "collision": "old-extra-note.md",
    "unknown": "ghost-missing.md",
    "no-extension": "old-extra",
    "legacy-composite": "legacy-notes.md",
    "standalone": "standalone-chat",
    "bob-collision": "old",
    "bob-pure": "old",
    "generated-cold": "generated-folder",
    "historical-task": "historical-task-id-old-title.md",
    "paper-prefix": "welcome-b1bf35aa1963-note.md",
    "paper-exact-note": "real-b1bf35aa1963",
    "paper-bare": "paper/review-document",
    "paper-file": "paper/review-document",
}
MESSAGE_METADATA = '{"attachments": [{"id": "attachment-1", "name": "a.txt"}]}'


def _seed(execute, *, data_api: bool = False) -> None:
    if data_api:
        execute(
            "INSERT INTO users (id, clerk_issuer, clerk_subject, verified_email_normalized, storage_owner_key, "
            "balance, status) VALUES "
            "('00000000-0000-0000-0000-000000000001', 'issuer-a', 'alice-clerk', 'alice@example.com', "
            "'alice-user', 0, 'active'), "
            "('00000000-0000-0000-0000-000000000002', 'issuer-a', 'bob-clerk', 'bob@example.com', "
            "'bob-user', 0, 'active'), "
            "('00000000-0000-0000-0000-000000000003', 'issuer-a', 'ambig-clerk', 'ambig1@example.com', "
            "'ambig-owner-a', 0, 'active'), "
            "('00000000-0000-0000-0000-000000000004', 'issuer-b', 'ambig-clerk', 'ambig2@example.com', "
            "'ambig-owner-b', 0, 'active')"
        )
    else:
        execute(
            "INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at) "
            "VALUES ('alice-clerk', 'alice-user', 'user', 0, NOW(), NOW()), "
            "('bob-clerk', 'bob-user', 'user', 0, NOW(), NOW())"
        )
    task_rows = [
        ("lecture", "alice-clerk", "lecture"),
        ("old", "alice-clerk", "old"),
        ("old-extra", "alice-clerk", "old-extra"),
        ("00000000-0000-0000-0000-0000000000a1", "alice-clerk", "generated-folder"),
        ("historical-task-id", "alice-clerk", "historical-folder"),
        ("welcome", "alice-clerk", "welcome"),
    ]
    if data_api:
        task_rows.append(("ambig-note", "ambig-clerk", "ambig-note"))
    for task_id, clerk, short_id in task_rows:
        execute(
            "INSERT INTO task_jobs (id, clerk_user_id, type, status, short_id, note_sort_order, note_pinned, "
            "model, original_filename, progress, created_at, updated_at) "
            "VALUES (:id, :clerk, 'note_generation', 'completed', :short_id, 0, FALSE, '', '', 0, "
            "CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            {"id": task_id, "clerk": clerk, "short_id": short_id},
        )
    index_rows = [
        ("alice-user", "lecture", "lecture.md"),
        ("alice-user", "old", "extra-note.md"),
        ("alice-user", "old-extra", "note.md"),
        ("alice-user", "index-only", "old-title.md"),
        ("alice-user", "welcome", "welcome_note.html"),
        ("alice-user", "real-b1bf35aa1963", "note.md"),
        ("bob-user", "old", "extra-note.md"),
    ]
    if data_api:
        index_rows.append(("ambig-owner-a", "ambig-note", "file.md"))
    for username, task_id, file_name in index_rows:
        execute(
            "INSERT INTO note_search_documents (username, task_id, file_name, title, note_type, content, "
            "search_text, deleted, dirty, modified_at) "
            "VALUES (:username, :task_id, :file_name, :file_name, 'markdown', '', '', FALSE, FALSE, 0)",
            {"username": username, "task_id": task_id, "file_name": file_name},
        )
    execute(
        "INSERT INTO note_trash (clerk_user_id, task_id, deleted_at) "
        "VALUES ('alice-clerk', 'trash-only', CURRENT_TIMESTAMP)"
    )
    conversations = [
        ("pure", "alice-clerk", "about lecture", "lecture"),
        ("exact", "alice-clerk", "about exact lecture", "lecture-lecture.md"),
        ("renamed", "alice-clerk", "about renamed lecture", "lecture-old-title.md"),
        ("trashed-conv", "alice-clerk", "about trashed conversation", "lecture-lecture.md"),
        ("trash-note", "alice-clerk", "about trashed note", "trash-only-notes.md"),
        ("index-only", "alice-clerk", "about indexed note", "index-only-notes.md"),
        ("collision", "alice-clerk", "about old or old-extra", "old-extra-note.md"),
        ("unknown", "alice-clerk", "about unknown ghost", "ghost-missing.md"),
        ("no-extension", "alice-clerk", "pure colliding task id", "old-extra"),
        ("legacy-composite", "alice-clerk", "about legacy storage", "legacy-notes.md"),
        ("standalone", "alice-clerk", "standalone chat", "standalone-chat"),
        ("bob-collision", "bob-clerk", "bob old or old-extra", "old-extra-note.md"),
        ("bob-pure", "bob-clerk", "bob pure old", "old"),
        (
            "generated-cold",
            "alice-clerk",
            "about generated note before its first index",
            "generated-folder-操作系统期末复习：进程调度、内存管理与文件系统的完整笔记.md",
        ),
        ("historical-task", "alice-clerk", "about a historical task id", "historical-task-id-old-title.md"),
        ("paper-bare", "alice-clerk", "bare paper", "review-document"),
        ("paper-file", "alice-clerk", "old paper", "review-document-note.md"),
        ("paper-prefix", "alice-clerk", "about a paper sharing the welcome prefix", "welcome-b1bf35aa1963-note.md"),
        ("paper-exact-note", "alice-clerk", "about a real note with a paper-shaped key", "real-b1bf35aa1963-note.md"),
    ]
    if data_api:
        conversations.append(("ambig", "ambig-clerk", "ambiguous account", "ambig-note-file.md"))
    for conversation_id, clerk, title, note_id in conversations:
        execute(
            "INSERT INTO chat_conversations (id, clerk_user_id, title, note_id, created_at, updated_at, deleted_at) "
            "VALUES (:id, :clerk, :title, :note_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, "
            "CASE WHEN :id = 'trashed-conv' THEN CURRENT_TIMESTAMP ELSE NULL END)",
            {"id": conversation_id, "clerk": clerk, "title": title, "note_id": note_id},
        )
    execute(
        "INSERT INTO chat_messages (id, conversation_id, clerk_user_id, role, parent_id, content, extra_metadata, "
        "created_at) VALUES ('m-exact', 'exact', 'alice-clerk', 'user', NULL, 'keep this message', "
        "CAST(:metadata AS jsonb), CURRENT_TIMESTAMP)",
        {"metadata": MESSAGE_METADATA},
    )

def _rows(query, sql: str, params: dict | None = None) -> list[dict]:
    return query(sql, params or {})


def _assert_migrated(rows, query, *, data_api: bool = False) -> None:
    stored = {row["id"]: row for row in rows}
    expected = {**EXPECTED_NOTE_IDS, **({"ambig": "ambig-note-file.md"} if data_api else {})}
    assert {key: row["note_id"] for key, row in stored.items()} == expected
    assert stored["exact"]["title"] == "about exact lecture"
    assert stored["trashed-conv"]["deleted_at"] is not None
    assert stored["trashed-conv"]["note_id"] == "lecture"
    messages = _rows(
        query,
        "SELECT conversation_id, content, extra_metadata->'attachments' AS attachments "
        "FROM chat_messages WHERE id = 'm-exact'",
    )
    assert messages == [
        {
            "conversation_id": "exact",
            "content": "keep this message",
            "attachments": [{"id": "attachment-1", "name": "a.txt"}],
        }
    ]


@pytest.fixture
def fresh_database_url(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("Alembic history is exercised on PostgreSQL")
    name = f"test_note_identity_{uuid.uuid4().hex[:10]}"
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


def _finish_migration(monkeypatch):
    from app.document_parsing import unfinished_folders
    from app.notes import chat_identity

    monkeypatch.setattr(chat_identity, "paper_document_ids", lambda _: {"review-document"})

    def inventory(username, *, include_note_history):
        assert include_note_history
        if username != "alice-user":
            return {}
        return {
            "lecture": {"lecture.md", "note_history/20261219T000000.000000Z~rename~old-title.md"},
            "trash-only": {"notes.md"},
            "generated-folder": {"操作系统期末复习：进程调度、内存管理与文件系统的完整笔记.md"},
        }

    monkeypatch.setattr(unfinished_folders, "task_folder_inventory", inventory)
    for name in ("alice", "bob", "ambig"):
        migrate_chat_note_ids(f"{name}-user", f"{name}-clerk")
    monkeypatch.setattr(unfinished_folders, "task_folder_inventory", lambda _: pytest.fail("second scan"))
    migrate_chat_note_ids("alice-user", "alice-clerk")


def test_alembic_upgrade_from_baseline_migrates_conversation_identities_once(fresh_database_url, monkeypatch):
    config = _alembic_config()
    command.upgrade(config, PREVIOUS_REVISION)
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            _seed(lambda sql, params=None: connection.execute(text(sql), params or {}))
    finally:
        scratch.dispose()

    command.upgrade(config, "a24dcdf6ce93")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.begin() as connection:
            connection.execute(text("UPDATE chat_conversations SET legacy_note_state=NULL WHERE id='renamed'"))
    finally:
        scratch.dispose()
    command.upgrade(config, "head")
    scratch = create_engine(fresh_database_url)
    try:
        monkeypatch.setattr(search_index, "engine", scratch)
        _finish_migration(monkeypatch)
        with scratch.connect() as connection:
            def query(sql, params=None):
                return [dict(row) for row in connection.execute(text(sql), params or {}).mappings()]

            rows = query("SELECT id, note_id, title, deleted_at FROM chat_conversations ORDER BY id")
            _assert_migrated(rows, query)
            head = ScriptDirectory.from_config(config).get_current_head()
            assert query("SELECT version_num FROM alembic_version") == [{"version_num": head}]

    finally:
        scratch.dispose()

    command.downgrade(config, "a8f1c2d3e4b5")
    scratch = create_engine(fresh_database_url)
    try:
        with scratch.connect() as connection:
            def query(sql, params=None):
                return [dict(row) for row in connection.execute(text(sql), params or {}).mappings()]

            rows = query("SELECT id, note_id, title, deleted_at FROM chat_conversations ORDER BY id")
            _assert_migrated(rows, query)
    finally:
        scratch.dispose()


def test_data_api_identity_migration_matches_alembic_and_is_idempotent(monkeypatch):
    migrations = [m for m in _load_migrations() if m.version in DATA_API_MIGRATIONS]
    assert [(m.version, m.name) for m in migrations] == list(DATA_API_MIGRATIONS.items())
    identity, *followups = migrations
    with scratch_database("test_chat_note_identity_data_api", "users") as database:
        with database.transaction() as transaction:
            assert transaction.query("SELECT to_regclass('auth_users') AS name") == [{"name": None}]
            _seed(transaction.execute, data_api=True)
        with database.transaction() as transaction:
            for sql in identity.statements:
                transaction.execute(sql)
        with database.transaction() as transaction:
            transaction.execute("UPDATE chat_conversations SET legacy_note_state=NULL WHERE id='renamed'")
            for migration in followups:
                for sql in migration.statements:
                    transaction.execute(sql)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(settings, "S3_LEGACY_BUCKET_NAME", "")
        monkeypatch.setattr(search_index, "_database", lambda: database)
        _finish_migration(monkeypatch)
        with database.transaction() as transaction:
            rows = transaction.query(
                "SELECT id, note_id, title, deleted_at FROM chat_conversations ORDER BY id"
            )
            _assert_migrated(rows, transaction.query, data_api=True)
        with database.transaction() as transaction:
            for sql in identity.statements:
                transaction.execute(sql)
        with database.transaction() as transaction:
            rows = transaction.query(
                "SELECT id, note_id, title, deleted_at FROM chat_conversations ORDER BY id"
            )
            _assert_migrated(rows, transaction.query, data_api=True)
