"""Shared behavioral contract for Railway and Aurora account persistence."""

from __future__ import annotations

import json
import shutil
import sqlite3
import tempfile
import threading
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from sqlmodel import Session, SQLModel

from app.auth.account_store import (
    AccountIssuerMismatchError,
    AccountSetupConflictError,
    AccountSetupRequiredError,
    DataApiAccountStore,
    SqlAlchemyAccountStore,
    VerifiedClerkIdentity,
)
from app.core.db_models import (
    ArtifactTrash,
    AuthUser,
    KnowledgeAnswerRow,
    KnowledgeChangeRow,
    KnowledgeImportRow,
    KnowledgeNoteScanRow,
    KnowledgePointRow,
    KnowledgeRelationRow,
    KnowledgeRelationTrash,
    KnowledgeReviewRow,
    KnowledgeSuggestionRow,
    NoteChapterProgressRow,
    NoteChapterReadRow,
    NoteReadingProgressRow,
    PluginDocumentLinkRow,
    PluginDocumentRow,
    QuizQuestionRow,
    QuizSetRow,
    StudyBranchTrash,
    TaskJob,
    TokenTransaction,
)
from app.shared.user_paths import validate_username

INITIAL_BALANCE = Decimal("1000")
_SCHEMA_DIR = tempfile.TemporaryDirectory()


def create_sqlite_schema(path: Path) -> None:
    """create_all costs about 0.3 s per SQLite file, so build it once per process and copy it."""
    template = Path(_SCHEMA_DIR.name) / "schema.sqlite3"
    if not template.exists():
        engine = create_engine(f"sqlite:///{template}")
        SQLModel.metadata.create_all(engine)
        engine.dispose()
    shutil.copyfile(template, path)


class SignupGrantWriteError(RuntimeError):
    """Injected ledger failure used to prove account/grant atomicity."""


class _FailureController:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._fail_next_signup_grant = False

    def fail_next_signup_grant(self) -> None:
        with self._lock:
            self._fail_next_signup_grant = True

    def consume_signup_failure(self) -> bool:
        with self._lock:
            should_fail = self._fail_next_signup_grant
            self._fail_next_signup_grant = False
            return should_fail


class _SqliteDataApiTransaction:
    def __init__(
        self,
        connection: sqlite3.Connection,
        statements: list[str],
        controller: _FailureController,
    ) -> None:
        self._connection = connection
        self._statements = statements
        self._controller = controller

    @staticmethod
    def _parameters(parameters: dict[str, Any] | None) -> dict[str, Any]:
        converted: dict[str, Any] = {}
        for key, value in (parameters or {}).items():
            if isinstance(value, Decimal):
                converted[key] = str(value)
            elif isinstance(value, datetime):
                converted[key] = value.isoformat()
            elif isinstance(value, dict):
                converted[key] = json.dumps(value, ensure_ascii=False, sort_keys=True)
            else:
                converted[key] = value
        return converted

    def execute(self, sql: str, parameters: dict[str, Any] | None = None) -> int:
        self._statements.append(sql)
        if "INSERT INTO token_transactions" in sql and self._controller.consume_signup_failure():
            raise SignupGrantWriteError("injected signup grant failure")
        cursor = self._connection.execute(sql, self._parameters(parameters))
        return cursor.rowcount

    def query(self, sql: str, parameters: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        self._statements.append(sql)
        cursor = self._connection.execute(sql, self._parameters(parameters))
        return [dict(row) for row in cursor.fetchall()]


class _SqliteDataApiDatabase:
    """SQLite transaction shim that executes the Data API adapter's real SQL."""

    def __init__(self, path: Path, controller: _FailureController) -> None:
        self._path = path
        self._controller = controller
        self.statements: list[str] = []

    @contextmanager
    def transaction(self) -> Iterator[_SqliteDataApiTransaction]:
        connection = sqlite3.connect(self._path, timeout=10, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("BEGIN IMMEDIATE")
        try:
            yield _SqliteDataApiTransaction(connection, self.statements, self._controller)
        except BaseException:
            connection.rollback()
            raise
        else:
            connection.commit()
        finally:
            connection.close()


@dataclass
class _StoreHarness:
    path: Path
    store: SqlAlchemyAccountStore | DataApiAccountStore
    controller: _FailureController
    ledger_count: Callable[[], int]
    statements: list[str]
    seed_task: Callable[[str, str], None]
    task_ids: Callable[[], set[str]]
    seed_knowledge: Callable[[str], None]
    knowledge_row_count: Callable[[], int]
    seed_legacy_account: Callable[[str, str, str], None] | None = None
    claim_legacy_namespace: Callable[[str], None] | None = None


def _verified(
    *,
    issuer: str = "https://clerk.test",
    subject: str = "user_ada",
    email: str = " Ada@Example.COM ",
) -> VerifiedClerkIdentity:
    return VerifiedClerkIdentity._from_authoritative_verifier(
        issuer=issuer,
        subject=subject,
        verified_primary_email=email,
    )


def _sqlalchemy_harness(path: Path) -> _StoreHarness:
    controller = _FailureController()
    statements: list[str] = []
    create_sqlite_schema(path)
    engine = create_engine(
        f"sqlite:///{path}",
        connect_args={"check_same_thread": False, "timeout": 10},
    )

    def before_cursor_execute(_connection, _cursor, statement, *_args) -> None:
        statements.append(statement)
        if "INSERT INTO token_transactions" in statement and controller.consume_signup_failure():
            raise SignupGrantWriteError("injected signup grant failure")

    event.listen(engine, "before_cursor_execute", before_cursor_execute)

    class ControlledSession(Session):
        def __enter__(self) -> ControlledSession:
            # SQLite has no row-level write locks; serialize test transactions
            # so concurrent calls exercise the adapter's database-backed replay path.
            self.connection().exec_driver_sql("BEGIN IMMEDIATE")
            return self

    factory = sessionmaker(bind=engine, class_=ControlledSession, expire_on_commit=False)

    def ledger_count() -> int:
        with Session(engine) as session:
            return len(
                session.exec(
                    select(TokenTransaction).where(TokenTransaction.transaction_type == "signup")
                ).all()
            )

    def seed_legacy_account(subject: str, email: str, storage_owner_key: str) -> None:
        with factory() as session:
            session.add(
                AuthUser(
                    clerk_user_id=subject,
                    username=storage_owner_key,
                    email=email,
                    token_balance=float(INITIAL_BALANCE),
                )
            )
            session.commit()

    def seed_task(subject: str, task_id: str) -> None:
        with Session(engine) as session:
            session.add(TaskJob(id=task_id, clerk_user_id=subject, type="notes", status="completed"))
            session.commit()

    def task_ids() -> set[str]:
        with Session(engine) as session:
            return {task.id for task in session.exec(select(TaskJob)).scalars()}

    def seed_knowledge(subject: str) -> None:
        with Session(engine) as session:
            session.add(KnowledgeNoteScanRow(clerk_user_id=subject, task_id="note"))
            session.add(
                KnowledgeSuggestionRow(
                    id=f"ks-{subject}", clerk_user_id=subject, term="v", term_key="v",
                    kind="concept", definition="value", source_task_id="note",
                )
            )
            session.add(KnowledgePointRow(id=f"kp-{subject}", clerk_user_id=subject, term="t", term_key="t"))
            session.add(KnowledgePointRow(id=f"kq-{subject}", clerk_user_id=subject, term="u", term_key="u"))
            session.add(
                KnowledgeRelationRow(
                    from_id=f"kp-{subject}",
                    to_id=f"kq-{subject}",
                    kind="prerequisite",
                    state="accepted",
                    source="manual",
                )
            )
            session.add(
                KnowledgeRelationTrash(
                    id=f"krt-{subject}",
                    clerk_user_id=subject,
                    from_id=f"kp-{subject}",
                    to_id=f"kq-{subject}",
                    kind="contains",
                    source="manual",
                    name="t ⊃ u",
                )
            )
            session.add(
                KnowledgeAnswerRow(
                    id=f"ka-{subject}",
                    point_id=f"kp-{subject}",
                    clerk_user_id=subject,
                    question_type="choice",
                    stem="s",
                    expected_answer="a",
                    user_answer="a",
                    correct=True,
                    grade="good",
                    fingerprint="f",
                    answered_at=datetime(2026, 12, 1),
                )
            )
            session.add(
                KnowledgeReviewRow(
                    id=f"kr-{subject}",
                    point_id=f"kp-{subject}",
                    clerk_user_id=subject,
                    grade="good",
                    reviewed_at=datetime(2026, 12, 1),
                    review_step=0,
                )
            )
            session.add(
                KnowledgeImportRow(
                    clerk_user_id=subject,
                    import_id=f"ki-{subject}",
                    request_digest="digest",
                    result="{}",
                    created_at=datetime(2026, 12, 1),
                )
            )
            session.add(
                KnowledgeChangeRow(
                    id=f"kc-{subject}",
                    clerk_user_id=subject,
                    kind="edit",
                    name="t",
                    payload="{}",
                    deleted_at=datetime(2026, 12, 1),
                )
            )
            session.add(NoteReadingProgressRow(clerk_user_id=subject, task_id=f"note-{subject}"))
            session.add(
                QuizSetRow(
                    id=f"qs-{subject}",
                    clerk_user_id=subject,
                    task_id=f"note-{subject}",
                    chapter_title="c",
                    chapter_digest="d",
                    placed_title="c",
                    placed_digest="d",
                    placed_outline='[["c", "d"]]',
                    model="m",
                )
            )
            session.add(
                QuizQuestionRow(
                    id=f"qq-{subject}",
                    set_id=f"qs-{subject}",
                    clerk_user_id=subject,
                    task_id=f"note-{subject}",
                    position=0,
                    stage="completion",
                    question_type="choice",
                    stem="s",
                    expected_answer="A",
                    explanation="e",
                    source_sentence="x",
                    source_start=0,
                    source_end=1,
                    point_id=f"kp-{subject}",
                    answer_id=f"ka-{subject}",
                )
            )
            session.flush()
            session.add(NoteChapterReadRow(clerk_user_id=subject, task_id=f"note-{subject}", read_no=1, read_permille=750))
            session.add(NoteChapterProgressRow(clerk_user_id=subject, task_id=f"note-{subject}", chapter_index=0))
            session.add(StudyBranchTrash(id=subject, clerk_user_id=subject, task_id="note", node_id="abcdef", name="Test"))
            session.add(ArtifactTrash(clerk_user_id=subject, kind="cheatsheet", item_id=f"sheet-{subject}", name="Sheet"))
            session.add(
                PluginDocumentRow(
                    id=f"pd-{subject}", clerk_user_id=subject, kind="plugin.demo.cards", key=f"doc-{subject}", name="Doc"
                )
            )
            session.flush()
            session.add(PluginDocumentLinkRow(document_id=f"pd-{subject}", target_type="note", target_id="note"))
            session.commit()

    def knowledge_row_count() -> int:
        with Session(engine) as session:
            return sum(
                len(session.exec(select(model)).all())
                for model in (
                    KnowledgeNoteScanRow,
                    KnowledgeSuggestionRow,
                    KnowledgePointRow,
                    KnowledgeRelationRow,
                    KnowledgeRelationTrash,
                    KnowledgeAnswerRow,
                    KnowledgeReviewRow,
                    KnowledgeImportRow,
                    KnowledgeChangeRow,
                    NoteReadingProgressRow,
                    NoteChapterProgressRow,
                    NoteChapterReadRow,
                    QuizSetRow,
                    QuizQuestionRow,
                    StudyBranchTrash,
                    ArtifactTrash,
                    PluginDocumentRow,
                    PluginDocumentLinkRow,
                )
            )

    return _StoreHarness(
        path=path,
        store=SqlAlchemyAccountStore(
            factory,
            configured_issuer="https://clerk.test",
            initial_token_balance=INITIAL_BALANCE,
        ),
        controller=controller,
        ledger_count=ledger_count,
        statements=statements,
        seed_task=seed_task,
        task_ids=task_ids,
        seed_knowledge=seed_knowledge,
        knowledge_row_count=knowledge_row_count,
        seed_legacy_account=seed_legacy_account,
    )


def _data_api_harness(path: Path) -> _StoreHarness:
    controller = _FailureController()
    database = _SqliteDataApiDatabase(path, controller)
    with sqlite3.connect(path) as connection:
        connection.executescript(
            """
            PRAGMA foreign_keys = ON;
            CREATE TABLE users (
                id TEXT PRIMARY KEY,
                clerk_issuer TEXT NOT NULL,
                clerk_subject TEXT NOT NULL,
                verified_email_normalized TEXT NOT NULL,
                storage_owner_key TEXT NOT NULL UNIQUE,
                balance NUMERIC NOT NULL,
                status TEXT NOT NULL DEFAULT 'active',
                display_name TEXT,
                role TEXT NOT NULL DEFAULT 'user',
                setup_completed_at TEXT,
                deletion_requested_at TEXT,
                deletion_purge_after TEXT,
                session_version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (clerk_issuer, clerk_subject)
            );
            CREATE TABLE token_transactions (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id),
                amount NUMERIC NOT NULL,
                transaction_type TEXT NOT NULL,
                grant_key TEXT UNIQUE,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE usage_events (call_id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE runtime_tasks (task_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id));
            CREATE TABLE legacy_recovery_claims (
                id TEXT PRIMARY KEY,
                claimed_by_user_id TEXT REFERENCES users(id)
            );
            CREATE TABLE legacy_paid_token_carryover (
                id TEXT PRIMARY KEY,
                claimed_by_user_id TEXT REFERENCES users(id)
            );
            CREATE TABLE note_folders (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE task_jobs (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE note_shares (
                token TEXT NOT NULL UNIQUE,
                visit_count INTEGER NOT NULL DEFAULT 0,
                last_visited_at TEXT,
                source_task_id TEXT PRIMARY KEY,
                owner_clerk_user_id TEXT NOT NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                expires_at TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE courses (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE course_prerequisites (
                course_id TEXT NOT NULL, prerequisite_id TEXT NOT NULL,
                PRIMARY KEY (course_id, prerequisite_id)
            );
            CREATE TABLE knowledge_relations (
                from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL,
                PRIMARY KEY (from_id, to_id, kind)
            );
            CREATE TABLE knowledge_relation_trash (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE account_exports (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL UNIQUE,
                clerk_user_id TEXT NOT NULL,
                issuer TEXT NOT NULL DEFAULT '',
                username TEXT NOT NULL,
                file_name TEXT NOT NULL,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                manifest_version INTEGER NOT NULL DEFAULT 1,
                counts TEXT,
                created_at TEXT NOT NULL,
                completed_at TEXT,
                expires_at TEXT,
                download_token_hash TEXT,
                download_token_expires_at TEXT,
                downloaded_at TEXT
            );
            CREATE TABLE chat_note_conflicts (clerk_user_id TEXT NOT NULL, fingerprint TEXT NOT NULL);
            CREATE TABLE chat_conversations (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE agent_turns (
                id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL, session_id TEXT, kind TEXT,
                provider TEXT, status TEXT, request TEXT
            );
            CREATE TABLE agent_turn_events (
                turn_id TEXT REFERENCES agent_turns(id), seq INTEGER, event TEXT, PRIMARY KEY (turn_id, seq)
            );
            CREATE TABLE chat_messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
                clerk_user_id TEXT NOT NULL
            );
            CREATE TABLE chat_user_instructions (
                clerk_user_id TEXT PRIMARY KEY,
                instruction TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE access_tokens (
                id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL, kind TEXT, name TEXT, token_hash TEXT,
                scopes TEXT, write_tier TEXT, created_at TEXT
            );
            CREATE TABLE agent_profiles (
                clerk_user_id TEXT NOT NULL,
                profile_id TEXT NOT NULL,
                name TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                endpoint_id TEXT NOT NULL DEFAULT '',
                model TEXT NOT NULL,
                mode TEXT NOT NULL DEFAULT '',
                thinking TEXT NOT NULL DEFAULT '',
                system_prompt TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (clerk_user_id, profile_id)
            );
            CREATE TABLE agent_provider_settings (
                clerk_user_id TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                hidden_models TEXT NOT NULL DEFAULT '[]',
                additional_models TEXT NOT NULL DEFAULT '[]',
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (clerk_user_id, provider_id)
            );
            CREATE TABLE purpose_defaults (
                clerk_user_id TEXT NOT NULL,
                purpose TEXT NOT NULL,
                profile_id TEXT,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (clerk_user_id, purpose),
                FOREIGN KEY (clerk_user_id, profile_id)
                    REFERENCES agent_profiles (clerk_user_id, profile_id)
            );
            CREATE TABLE transcription_settings (
                clerk_user_id TEXT PRIMARY KEY,
                endpoint_id TEXT NOT NULL,
                model TEXT NOT NULL,
                language TEXT NOT NULL DEFAULT '',
                chunk_seconds INTEGER,
                parallel INTEGER,
                timestamps TEXT,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE llm_provider_configs (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE knowledge_note_scans (clerk_user_id TEXT NOT NULL, task_id TEXT NOT NULL);
            CREATE TABLE knowledge_suggestions (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE knowledge_points (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE knowledge_answers (
                id TEXT PRIMARY KEY,
                point_id TEXT NOT NULL REFERENCES knowledge_points(id),
                clerk_user_id TEXT NOT NULL
            );
            CREATE TABLE knowledge_reviews (
                id TEXT PRIMARY KEY,
                point_id TEXT NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
                clerk_user_id TEXT NOT NULL
            );
            CREATE TABLE knowledge_imports (
                clerk_user_id TEXT NOT NULL,
                import_id TEXT NOT NULL,
                request_digest TEXT NOT NULL,
                result TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (clerk_user_id, import_id)
            );
            CREATE TABLE knowledge_changes (
                id TEXT PRIMARY KEY,
                clerk_user_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                name TEXT NOT NULL,
                payload TEXT NOT NULL,
                deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE note_reading_progress (clerk_user_id TEXT NOT NULL, task_id TEXT NOT NULL);
            CREATE TABLE note_chapter_reads (clerk_user_id TEXT NOT NULL, task_id TEXT NOT NULL);
            CREATE TABLE note_chapter_progress (clerk_user_id TEXT NOT NULL, task_id TEXT NOT NULL);
            CREATE TABLE quiz_sets (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE quiz_questions (
                id TEXT PRIMARY KEY,
                set_id TEXT NOT NULL REFERENCES quiz_sets(id),
                point_id TEXT REFERENCES knowledge_points(id),
                answer_id TEXT REFERENCES knowledge_answers(id),
                clerk_user_id TEXT NOT NULL
            );
            CREATE TABLE note_trash (clerk_user_id TEXT NOT NULL, task_id TEXT NOT NULL);
            CREATE TABLE study_branch_trash (id TEXT PRIMARY KEY, clerk_user_id TEXT NOT NULL);
            CREATE TABLE artifact_trash (
                clerk_user_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                item_id TEXT NOT NULL,
                name TEXT NOT NULL,
                deleted_at TEXT NOT NULL,
                PRIMARY KEY (clerk_user_id, kind, item_id)
            );
            CREATE TABLE plugin_documents (
                id TEXT PRIMARY KEY,
                clerk_user_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                key TEXT NOT NULL,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                deleted_at TEXT,
                UNIQUE (clerk_user_id, kind, key)
            );
            CREATE TABLE plugin_document_links (
                document_id TEXT NOT NULL REFERENCES plugin_documents(id) ON DELETE CASCADE,
                target_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                merged_from TEXT,
                PRIMARY KEY (document_id, target_type, target_id)
            );
            CREATE TABLE plugin_settings (
                clerk_user_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                enabled INTEGER NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (clerk_user_id, plugin_id)
            );
            CREATE TABLE plugin_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                clerk_user_id TEXT NOT NULL,
                plugin_id TEXT NOT NULL,
                event TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                last_error TEXT,
                failed_at TEXT
            );
            CREATE TABLE artifacts (
                id TEXT PRIMARY KEY,
                workspace TEXT NOT NULL,
                kind TEXT NOT NULL,
                key TEXT NOT NULL,
                version INTEGER NOT NULL,
                content_ref TEXT,
                schema_version INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'accepted',
                validation_report TEXT,
                producer TEXT,
                input_lineage TEXT,
                params_hash TEXT,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (workspace, kind, key, version)
            );
            CREATE TABLE op_records (
                id TEXT PRIMARY KEY,
                workspace TEXT NOT NULL
            );
            CREATE TABLE workspace_migrations (
                workspace TEXT NOT NULL,
                name TEXT NOT NULL,
                migrated_at TEXT NOT NULL,
                PRIMARY KEY (workspace, name)
            );
            CREATE TABLE artifact_heads (
                workspace TEXT NOT NULL,
                kind TEXT NOT NULL,
                key TEXT NOT NULL,
                artifact_id TEXT NOT NULL,
                version INTEGER NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (workspace, kind, key)
            );
            """
        )

    def ledger_count() -> int:
        with sqlite3.connect(path) as connection:
            return connection.execute(
                "SELECT count(*) FROM token_transactions WHERE transaction_type = 'signup'"
            ).fetchone()[0]

    def seed_task(subject: str, task_id: str) -> None:
        with sqlite3.connect(path) as connection:
            connection.execute("INSERT INTO task_jobs (id, clerk_user_id) VALUES (?, ?)", (task_id, subject))

    def task_ids() -> set[str]:
        with sqlite3.connect(path) as connection:
            return {row[0] for row in connection.execute("SELECT id FROM task_jobs")}

    def seed_knowledge(subject: str) -> None:
        with sqlite3.connect(path) as connection:
            for point_id in (f"kp-{subject}", f"kq-{subject}"):
                connection.execute("INSERT INTO knowledge_points (id, clerk_user_id) VALUES (?, ?)", (point_id, subject))
            connection.execute(
                "INSERT INTO knowledge_relations (from_id, to_id, kind) VALUES (?, ?, 'prerequisite')",
                (f"kp-{subject}", f"kq-{subject}"),
            )
            connection.execute(
                "INSERT INTO knowledge_answers (id, point_id, clerk_user_id) VALUES (?, ?, ?)",
                (f"ka-{subject}", f"kp-{subject}", subject),
            )
            connection.execute(
                "INSERT INTO knowledge_reviews (id, point_id, clerk_user_id) VALUES (?, ?, ?)",
                (f"kr-{subject}", f"kp-{subject}", subject),
            )
            connection.execute(
                "INSERT INTO knowledge_imports (clerk_user_id, import_id, request_digest, result, created_at)"
                " VALUES (?, ?, 'digest', '{}', CURRENT_TIMESTAMP)",
                (subject, f"ki-{subject}"),
            )
            connection.execute(
                "INSERT INTO knowledge_changes (id, clerk_user_id, kind, name, payload)"
                " VALUES (?, ?, 'edit', 't', '{}')",
                (f"kc-{subject}", subject),
            )
            connection.execute(
                "INSERT INTO knowledge_relation_trash (id, clerk_user_id) VALUES (?, ?)", (f"krt-{subject}", subject)
            )
            connection.execute(
                "INSERT INTO knowledge_suggestions (id, clerk_user_id) VALUES (?, ?)", (f"ks-{subject}", subject)
            )
            for table in ("knowledge_note_scans", "note_reading_progress", "note_chapter_progress", "note_chapter_reads"):
                connection.execute(f"INSERT INTO {table} (clerk_user_id, task_id) VALUES (?, ?)", (subject, "note"))
            connection.execute("INSERT INTO study_branch_trash (id, clerk_user_id) VALUES (?, ?)", (subject, subject))
            connection.execute("INSERT INTO quiz_sets (id, clerk_user_id) VALUES (?, ?)", (f"qs-{subject}", subject))
            connection.execute(
                "INSERT INTO quiz_questions (id, set_id, point_id, answer_id, clerk_user_id) VALUES (?, ?, ?, ?, ?)",
                (f"qq-{subject}", f"qs-{subject}", f"kp-{subject}", f"ka-{subject}", subject),
            )
            connection.execute(
                "INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at)"
                " VALUES (?, 'cheatsheet', ?, 'Sheet', CURRENT_TIMESTAMP)",
                (subject, f"sheet-{subject}"),
            )
            connection.execute(
                "INSERT INTO plugin_documents (id, clerk_user_id, kind, key, name)"
                " VALUES (?, ?, 'plugin.demo.cards', ?, 'Doc')",
                (f"pd-{subject}", subject, f"doc-{subject}"),
            )
            connection.execute(
                "INSERT INTO plugin_document_links (document_id, target_type, target_id)"
                " VALUES (?, 'note', 'note')",
                (f"pd-{subject}",),
            )

    def knowledge_row_count() -> int:
        with sqlite3.connect(path) as connection:
            return connection.execute(
                "SELECT (SELECT count(*) FROM knowledge_points) + (SELECT count(*) FROM knowledge_answers)"
                " + (SELECT count(*) FROM knowledge_relations)"
                " + (SELECT count(*) FROM knowledge_relation_trash)"
                " + (SELECT count(*) FROM knowledge_reviews)"
                " + (SELECT count(*) FROM knowledge_imports)"
                " + (SELECT count(*) FROM knowledge_changes)"
                " + (SELECT count(*) FROM knowledge_suggestions) + (SELECT count(*) FROM knowledge_note_scans)"
                " + (SELECT count(*) FROM note_chapter_reads)"
                " + (SELECT count(*) FROM note_reading_progress) + (SELECT count(*) FROM note_chapter_progress)"
                " + (SELECT count(*) FROM study_branch_trash) + (SELECT count(*) FROM artifact_trash)"
                " + (SELECT count(*) FROM plugin_documents) + (SELECT count(*) FROM plugin_document_links)"
                " + (SELECT count(*) FROM quiz_sets) + (SELECT count(*) FROM quiz_questions)"
            ).fetchone()[0]

    def claim_legacy_namespace(subject: str) -> None:
        with sqlite3.connect(path) as connection:
            connection.execute(
                "INSERT INTO legacy_recovery_claims (id, claimed_by_user_id) "
                "SELECT 'claim', id FROM users WHERE clerk_subject = ?",
                (subject,),
            )

    return _StoreHarness(
        path=path,
        store=DataApiAccountStore(database, initial_token_balance=INITIAL_BALANCE),
        controller=controller,
        ledger_count=ledger_count,
        statements=database.statements,
        seed_task=seed_task,
        task_ids=task_ids,
        seed_knowledge=seed_knowledge,
        knowledge_row_count=knowledge_row_count,
        claim_legacy_namespace=claim_legacy_namespace,
    )


@pytest.fixture(params=("sqlalchemy", "data_api"))
def account_store_harness(request: pytest.FixtureRequest, tmp_path: Path) -> _StoreHarness:
    path = tmp_path / f"{request.param}.sqlite3"
    if request.param == "sqlalchemy":
        return _sqlalchemy_harness(path)
    return _data_api_harness(path)


def test_first_verified_sync_atomically_creates_account_and_signup_grant(
    account_store_harness: _StoreHarness,
) -> None:
    account = account_store_harness.store.sync_verified(_verified())

    assert account.issuer == "https://clerk.test"
    assert account.subject == "user_ada"
    assert account.verified_email_normalized == "ada@example.com"
    assert account.storage_owner_key
    assert validate_username(account.storage_owner_key) == account.storage_owner_key
    assert account.token_balance == INITIAL_BALANCE
    assert account.role == "user"
    assert account.setup_complete is False
    assert account_store_harness.ledger_count() == 1


def test_signup_grant_failure_rolls_back_the_new_account(
    account_store_harness: _StoreHarness,
) -> None:
    account_store_harness.controller.fail_next_signup_grant()

    with pytest.raises(SignupGrantWriteError):
        account_store_harness.store.sync_verified(_verified())

    assert account_store_harness.store.get("https://clerk.test", "user_ada") is None
    assert account_store_harness.ledger_count() == 0


def test_verified_identity_has_no_public_constructor() -> None:
    with pytest.raises(TypeError):
        VerifiedClerkIdentity(  # type: ignore[call-arg]
            issuer="https://clerk.test",
            subject="user_ada",
            verified_primary_email="ada@example.com",
        )


def test_sequential_sync_reuses_account_grant_and_storage_owner(
    account_store_harness: _StoreHarness,
) -> None:
    first = account_store_harness.store.sync_verified(_verified())
    replayed = account_store_harness.store.sync_verified(
        _verified(email=" ADA+NEW@Example.COM ")
    )

    assert replayed.id == first.id
    assert replayed.storage_owner_key == first.storage_owner_key
    assert replayed.verified_email_normalized == "ada+new@example.com"
    assert replayed.token_balance == INITIAL_BALANCE
    assert account_store_harness.ledger_count() == 1


def test_concurrent_sync_creates_one_account_and_one_grant(
    account_store_harness: _StoreHarness,
) -> None:
    with ThreadPoolExecutor(max_workers=8) as executor:
        accounts = list(
            executor.map(
                account_store_harness.store.sync_verified,
                [_verified()] * 8,
            )
        )

    assert len({account.id for account in accounts}) == 1
    assert len({account.storage_owner_key for account in accounts}) == 1
    assert account_store_harness.ledger_count() == 1


def test_two_subjects_with_the_same_email_remain_independent(
    account_store_harness: _StoreHarness,
) -> None:
    accounts = [
        account_store_harness.store.sync_verified(
            _verified(subject="subject-one", email="same@example.com")
        ),
        account_store_harness.store.sync_verified(
            _verified(subject="subject-two", email="same@example.com")
        ),
    ]

    assert len({account.id for account in accounts}) == 2
    assert len({account.storage_owner_key for account in accounts}) == 2
    assert account_store_harness.ledger_count() == 2
    assert all("legacy_recovery" not in statement.lower() for statement in account_store_harness.statements)


def test_data_api_exports_and_deletion_are_scoped_by_issuer(tmp_path: Path) -> None:
    harness = _data_api_harness(tmp_path / "issuer-exports.sqlite3")
    first = harness.store.sync_verified(
        _verified(issuer="https://issuer-a.test", subject="same-subject")
    )
    second = harness.store.sync_verified(
        _verified(issuer="https://issuer-b.test", subject="same-subject")
    )
    created_at = datetime(2026, 12, 1, 9, 0, 0)
    for label, account in (("a", first), ("b", second)):
        harness.store.create_export(
            export_id=f"export-{label}",
            task_id=f"task-export-{label}",
            issuer=account.issuer,
            subject=account.subject,
            username=account.storage_owner_key,
            file_name=f"{label}.zip",
            size_bytes=10,
            manifest_version=1,
            counts={},
            created_at=created_at,
            completed_at=created_at,
            expires_at=created_at + timedelta(days=7),
        )

    first_export = harness.store.get_export("export-a")
    second_export = harness.store.get_export("export-b")
    assert first_export is not None and first_export.issuer == first.issuer
    assert second_export is not None and second_export.issuer == second.issuer

    assert harness.store.delete_by_storage_owner_key(first.issuer, first.storage_owner_key)

    assert harness.store.get_export("export-a") is None
    assert harness.store.get_export("export-b") is not None
    assert harness.store.get(second.issuer, second.subject) == second


def test_sqlalchemy_store_rejects_an_identity_from_another_issuer(tmp_path: Path) -> None:
    harness = _sqlalchemy_harness(tmp_path / "wrong-issuer.sqlite3")

    with pytest.raises(AccountIssuerMismatchError):
        harness.store.sync_verified(_verified(issuer="https://other-clerk.test"))

    assert harness.ledger_count() == 0


def test_sqlalchemy_store_reuses_an_existing_raw_subject_account(tmp_path: Path) -> None:
    harness = _sqlalchemy_harness(tmp_path / "legacy.sqlite3")
    assert harness.seed_legacy_account is not None
    harness.seed_legacy_account("legacy_subject", "old@example.com", "legacy_storage_owner")

    account = harness.store.sync_verified(
        _verified(subject="legacy_subject", email="new@example.com")
    )

    assert account.id == "legacy_subject"
    assert account.storage_owner_key == "legacy_storage_owner"
    assert account.verified_email_normalized == "new@example.com"
    assert harness.ledger_count() == 0


def test_setup_is_idempotent_then_rename_keeps_the_storage_owner(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    with pytest.raises(AccountSetupRequiredError):
        account_store_harness.store.update_display_name(
            created.issuer,
            created.subject,
            "Grace",
        )

    completed = account_store_harness.store.complete_setup(
        created.issuer,
        created.subject,
        "  Ada Lovelace  ",
    )
    replayed = account_store_harness.store.complete_setup(
        created.issuer,
        created.subject,
        "Ada Lovelace",
    )

    assert completed.display_name == "Ada Lovelace"
    assert completed.setup_complete is True
    assert completed.storage_owner_key == created.storage_owner_key
    assert replayed == completed

    with pytest.raises(AccountSetupConflictError):
        account_store_harness.store.complete_setup(
            created.issuer,
            created.subject,
            "Different Name",
        )

    assert account_store_harness.store.get(created.issuer, created.subject) == completed

    updated = account_store_harness.store.update_display_name(
        created.issuer,
        created.subject,
        "  Grace Hopper  ",
    )

    assert updated.display_name == "Grace Hopper"
    assert updated.storage_owner_key == created.storage_owner_key
    assert updated.setup_complete is True
    assert account_store_harness.store.get(created.issuer, created.subject) == updated


def test_delete_by_storage_owner_key_removes_the_account_and_its_owned_rows(
    account_store_harness: _StoreHarness,
) -> None:
    deleted = account_store_harness.store.sync_verified(_verified(subject="user_deleted"))
    kept = account_store_harness.store.sync_verified(_verified(subject="user_kept"))
    account_store_harness.seed_task("user_deleted", "deleted-task")
    account_store_harness.seed_task("user_kept", "kept-task")
    account_store_harness.seed_knowledge("user_deleted")
    account_store_harness.seed_knowledge("user_kept")
    assert account_store_harness.knowledge_row_count() == 38
    with sqlite3.connect(account_store_harness.path) as db:
        for user in ("user_deleted", "user_kept"):
            db.execute(
                "INSERT INTO agent_turns (id, clerk_user_id, session_id, kind, provider, status, request)"
                " VALUES (?, ?, ?, 'chat', 'pi', 'queued', '{}')",
                (user, user, user),
            )
            db.execute("INSERT INTO agent_turn_events (turn_id, seq, event) VALUES (?, 1, '{}')", (user,))
        db.executemany(
            "INSERT INTO chat_note_conflicts (clerk_user_id, fingerprint) VALUES (?, ?)",
            [("user_deleted", "a" * 64), ("user_kept", "a" * 64)],
        )
        db.executemany(
            "INSERT INTO chat_user_instructions (clerk_user_id, instruction, updated_at)"
            " VALUES (?, ?, CURRENT_TIMESTAMP)",
            [("user_deleted", "Deleted style"), ("user_kept", "Kept style")],
        )
        db.executemany(
            "INSERT INTO access_tokens (id, clerk_user_id, kind, name, token_hash, scopes, write_tier, created_at)"
            " VALUES (?, ?, 'personal', 'MCP', ?, '[]', 'read', CURRENT_TIMESTAMP)",
            [("t1", "user_deleted", "h1"), ("t2", "user_kept", "h2")],
        )
        db.executemany(
            "INSERT INTO agent_profiles (clerk_user_id, profile_id, name, provider_id, endpoint_id,"
            " model, updated_at) VALUES (?, ?, ?, 'pi', 'mine', ?, CURRENT_TIMESTAMP)",
            [("user_deleted", "p1", "Deleted", "m1"), ("user_kept", "p2", "Kept", "m2")],
        )
        db.executemany(
            "INSERT INTO agent_provider_settings (clerk_user_id, provider_id, hidden_models,"
            " additional_models, updated_at) VALUES (?, 'claude', ?, ?, CURRENT_TIMESTAMP)",
            [("user_deleted", '["m1"]', '["m2"]'), ("user_kept", "[]", "[]")],
        )
        db.executemany(
            "INSERT INTO purpose_defaults (clerk_user_id, purpose, profile_id, updated_at)"
            " VALUES (?, ?, ?, CURRENT_TIMESTAMP)",
            [("user_deleted", "chat", "p1"), ("user_deleted", "translation", None), ("user_kept", "chat", "p2")],
        )
        db.executemany(
            "INSERT INTO transcription_settings (clerk_user_id, endpoint_id, model, updated_at)"
            " VALUES (?, 'endpoint', 'whisper-large-v3', CURRENT_TIMESTAMP)",
            [("user_deleted",), ("user_kept",)],
        )
        db.executemany(
            "INSERT INTO plugin_settings (clerk_user_id, plugin_id, enabled) VALUES (?, ?, ?)",
            [("user_deleted", "sample-kit", 1), ("user_kept", "sample-kit", 1)],
        )
        db.executemany(
            "INSERT INTO plugin_events (clerk_user_id, plugin_id, event, payload) VALUES (?, ?, ?, '{}')",
            [
                ("user_deleted", "sample-kit", "note.trashed"),
                ("user_deleted", "sample-kit", "account.purged"),
                ("user_kept", "sample-kit", "note.trashed"),
                ("user_kept", "sample-kit", "account.purged"),
            ],
        )

    assert account_store_harness.store.delete_by_storage_owner_key(
        "https://clerk.test", deleted.storage_owner_key
    ) is True

    assert account_store_harness.store.get("https://clerk.test", "user_deleted") is None
    assert account_store_harness.store.get("https://clerk.test", "user_kept") == kept
    assert account_store_harness.ledger_count() == 1
    assert account_store_harness.task_ids() == {"kept-task"}
    assert account_store_harness.knowledge_row_count() == 19
    with sqlite3.connect(account_store_harness.path) as db:
        assert db.execute("SELECT clerk_user_id FROM knowledge_suggestions").fetchall() == [("user_kept",)]
        assert db.execute("SELECT clerk_user_id FROM knowledge_imports").fetchall() == [("user_kept",)]
        assert db.execute("SELECT clerk_user_id FROM knowledge_changes").fetchall() == [("user_kept",)]
        assert db.execute("SELECT clerk_user_id FROM knowledge_note_scans").fetchall() == [("user_kept",)]
        assert db.execute("SELECT clerk_user_id FROM chat_note_conflicts").fetchall() == [("user_kept",)]
        assert db.execute("SELECT clerk_user_id, id FROM plugin_documents").fetchall() == [("user_kept", "pd-user_kept")]
        assert db.execute("SELECT document_id, target_id FROM plugin_document_links").fetchall() == [
            ("pd-user_kept", "note")
        ]
        assert db.execute(
            "SELECT clerk_user_id, plugin_id, enabled FROM plugin_settings ORDER BY clerk_user_id, plugin_id"
        ).fetchall() == [("user_kept", "sample-kit", 1)]
        assert db.execute(
            "SELECT clerk_user_id, plugin_id, event FROM plugin_events ORDER BY clerk_user_id, event, plugin_id"
        ).fetchall() == [
            ("user_deleted", "sample-kit", "account.purged"),
            ("user_kept", "sample-kit", "account.purged"),
            ("user_kept", "sample-kit", "note.trashed"),
        ]
        assert db.execute("SELECT clerk_user_id FROM agent_turns").fetchall() == [("user_kept",)]
        assert db.execute("SELECT turn_id FROM agent_turn_events").fetchall() == [("user_kept",)]
        assert db.execute(
            "SELECT clerk_user_id, instruction FROM chat_user_instructions"
        ).fetchall() == [("user_kept", "Kept style")]
        assert db.execute("SELECT clerk_user_id, id FROM access_tokens").fetchall() == [("user_kept", "t2")]
        assert db.execute("SELECT clerk_user_id, profile_id FROM agent_profiles").fetchall() == [("user_kept", "p2")]
        assert db.execute(
            "SELECT clerk_user_id, provider_id FROM agent_provider_settings"
        ).fetchall() == [("user_kept", "claude")]
        assert db.execute("SELECT clerk_user_id, purpose, profile_id FROM purpose_defaults").fetchall() == [
            ("user_kept", "chat", "p2")
        ]
        assert db.execute(
            "SELECT clerk_user_id, endpoint_id, model FROM transcription_settings"
        ).fetchall() == [("user_kept", "endpoint", "whisper-large-v3")]
    assert account_store_harness.store.delete_by_storage_owner_key(
        "https://clerk.test", deleted.storage_owner_key
    ) is False


def _seed_active_share(path: Path, subject: str) -> None:
    with sqlite3.connect(path) as connection:
        connection.execute(
            "INSERT OR REPLACE INTO note_shares "
            "(token, visit_count, source_task_id, owner_clerk_user_id, is_active, created_at, updated_at) "
            "VALUES (?, 0, ?, ?, 1, '2026-01-01T00:00:00', '2026-01-01T00:00:00')",
            (f"token-{subject}", f"task-{subject}", subject),
        )


def _share_active(path: Path, subject: str) -> int:
    with sqlite3.connect(path) as connection:
        row = connection.execute(
            "SELECT is_active FROM note_shares WHERE source_task_id = ?",
            (f"task-{subject}",),
        ).fetchone()
    assert row is not None
    return int(row[0])


def test_schedule_deletion_starts_grace_period_once_and_revokes_shares(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    _seed_active_share(account_store_harness.path, created.subject)
    requested = datetime(2026, 12, 1, 9, 0, 0)
    purge_after = requested + timedelta(days=7)

    scheduled = account_store_harness.store.schedule_deletion(
        created.issuer,
        created.subject,
        requested_at=requested,
        purge_after=purge_after,
    )
    repeated = account_store_harness.store.schedule_deletion(
        created.issuer,
        created.subject,
        requested_at=requested + timedelta(hours=1),
        purge_after=purge_after + timedelta(hours=1),
    )

    assert scheduled is not None and repeated is not None
    assert scheduled.deletion_requested_at == requested
    assert scheduled.deletion_purge_after == purge_after
    assert scheduled.session_version == created.session_version + 1
    assert repeated.session_version == scheduled.session_version
    assert repeated.deletion_requested_at == requested
    assert _share_active(account_store_harness.path, created.subject) == 0


def test_begin_deletion_purge_marks_unscheduled_account_due_and_revokes_access(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    _seed_active_share(account_store_harness.path, created.subject)
    marked_at = datetime(2026, 12, 1, 9, 0, 0)

    marked = account_store_harness.store.begin_deletion_purge(
        created.issuer, created.subject, now=marked_at
    )

    assert marked is not None
    assert marked.deletion_requested_at == marked_at
    assert marked.deletion_purge_after == marked_at
    assert marked.deletion_due(now=marked_at)
    assert marked.session_version == created.session_version + 1
    assert _share_active(account_store_harness.path, created.subject) == 0


def test_cancel_deletion_clears_schedule_and_keeps_session_version(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    _seed_active_share(account_store_harness.path, created.subject)
    requested = datetime(2026, 12, 1, 9, 0, 0)
    scheduled = account_store_harness.store.schedule_deletion(
        created.issuer,
        created.subject,
        requested_at=requested,
        purge_after=requested + timedelta(days=7),
    )
    assert scheduled is not None
    assert _share_active(account_store_harness.path, created.subject) == 0

    cancelled = account_store_harness.store.cancel_deletion(created.issuer, created.subject)

    assert cancelled is not None
    assert cancelled.deletion_requested_at is None
    assert cancelled.deletion_purge_after is None
    assert cancelled.session_version == scheduled.session_version
    assert _share_active(account_store_harness.path, created.subject) == 1


def test_list_due_deletions_returns_only_elapsed_grace_periods(
    account_store_harness: _StoreHarness,
) -> None:
    due = account_store_harness.store.sync_verified(_verified(subject="due"))
    pending = account_store_harness.store.sync_verified(_verified(subject="pending"))
    base = datetime(2026, 12, 1, 9, 0, 0)
    account_store_harness.store.schedule_deletion(
        due.issuer, due.subject, requested_at=base, purge_after=base + timedelta(days=7)
    )
    account_store_harness.store.schedule_deletion(
        pending.issuer, pending.subject, requested_at=base + timedelta(days=1),
        purge_after=base + timedelta(days=8),
    )

    due_accounts = account_store_harness.store.list_due_deletions(base + timedelta(days=7))

    assert [account.subject for account in due_accounts] == ["due"]


def test_export_record_download_token_is_single_use(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    created_at = datetime(2026, 12, 1, 9, 0, 0)
    record = account_store_harness.store.create_export(
        export_id="export-1",
        task_id="task-export-1",
        issuer=created.issuer,
        subject=created.subject,
        username=created.storage_owner_key,
        file_name="export.zip",
        size_bytes=123,
        manifest_version=1,
        counts={"notes": 2},
        created_at=created_at,
        completed_at=created_at + timedelta(seconds=5),
        expires_at=created_at + timedelta(days=7),
    )

    assert record.counts == {"notes": 2}
    assert record.downloaded_at is None
    assert account_store_harness.store.set_export_download_token(
        "export-1", token_hash="hash-1", token_expires_at=created_at + timedelta(minutes=15)
    )

    consumed = account_store_harness.store.consume_export_download_token(
        "export-1", token_hash="hash-1", now=created_at + timedelta(minutes=1)
    )
    replayed = account_store_harness.store.consume_export_download_token(
        "export-1", token_hash="hash-1", now=created_at + timedelta(minutes=2)
    )

    assert consumed is not None
    assert consumed.downloaded_at == created_at + timedelta(minutes=1)
    assert consumed.download_token_hash is None
    assert replayed is None
    assert account_store_harness.store.set_export_download_token(
        "export-1", token_hash="hash-2", token_expires_at=created_at + timedelta(minutes=16)
    ) is False


def test_expired_exports_are_listed_and_deleted(
    account_store_harness: _StoreHarness,
) -> None:
    created = account_store_harness.store.sync_verified(_verified())
    created_at = datetime(2026, 12, 1, 9, 0, 0)

    def create_export(export_id: str, expires_at: datetime) -> None:
        account_store_harness.store.create_export(
            export_id=export_id,
            task_id=f"task-{export_id}",
            issuer=created.issuer,
            subject=created.subject,
            username=created.storage_owner_key,
            file_name="export.zip",
            size_bytes=10,
            manifest_version=1,
            counts={},
            created_at=created_at,
            completed_at=created_at,
            expires_at=expires_at,
        )

    create_export("export-expired", created_at + timedelta(days=1))
    create_export("export-active", created_at + timedelta(days=8))

    expired = account_store_harness.store.list_expired_exports(created_at + timedelta(days=2))
    assert [record.id for record in expired] == ["export-expired"]
    assert account_store_harness.store.delete_export("export-expired") is True
    assert account_store_harness.store.get_export("export-expired") is None
    assert account_store_harness.store.delete_export("export-expired") is False
    assert account_store_harness.store.get_export("export-active") is not None
