"""Account data export: collection boundaries, redaction, task lifecycle and download links."""

from __future__ import annotations

import io
import json
import os
import time
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy import delete as sql_delete
from sqlalchemy.orm import sessionmaker
from sqlmodel import Session as SQLModelSession
from sqlmodel import select

from app.auth import account_export, account_routes
from app.auth import runtime as auth_runtime
from app.auth.account_data_scope import ACCOUNT_DATA_SCOPE, ScopeQuery
from app.auth.account_store import AccountExportRecord, SqlAlchemyAccountStore, VerifiedClerkIdentity
from app.auth.dependencies import CurrentUser
from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    AccessTokenRow,
    AccountExport,
    AgentProfileRow,
    AgentProviderSettingsRow,
    ArtifactHeadRow,
    ArtifactRow,
    AuthUser,
    ChatConversation,
    ChatMessage,
    ChatUserInstruction,
    Course,
    CoursePrerequisite,
    KnowledgeAnswerRow,
    KnowledgeChangeRow,
    KnowledgeImportRow,
    KnowledgeNoteScanRow,
    KnowledgePointRow,
    KnowledgeRelationRow,
    KnowledgeRelationTrash,
    KnowledgeSuggestionRow,
    LLMProviderConfig,
    NoteChapterProgressRow,
    NoteChapterReadRow,
    NoteFolder,
    NoteReadingProgressRow,
    NoteShare,
    PluginDocumentLinkRow,
    PluginDocumentRow,
    PurposeDefaultRow,
    QuizQuestionRow,
    QuizSetRow,
    TaskJob,
    TokenTransaction,
    TranscriptionSettingsRow,
    UsageEvent,
)
from app.document_parsing import job_operations, task_service
from app.kernel import plugin_documents
from app.kernel.artifacts import get_artifact_store
from app.main import app
from app.persistence.data_api import DataApiResponseTooLargeError
from app.shared.path_helper import UniversalFileHandler, get_data_dir
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import get_user_app_dir
from tests.auth.test_account_store_contract import create_sqlite_schema

ISSUER = "https://clerk.test"
ALICE_SECRET = "sk-" + "x" * 21
BOB_SECRET = "sk-live-bob-secret-456"


@dataclass
class ExportEnv:
    store: SqlAlchemyAccountStore
    sqlite_engine: Any
    alice: Any
    bob: Any
    task_ids: list[str] = field(default_factory=list)
    usernames: list[str] = field(default_factory=list)

    def token(self, account: Any) -> dict[str, str]:
        value = create_access_token(
            account.subject,
            account.storage_owner_key,
            account.role,
            session_version=account.session_version,
        )
        return {"Authorization": f"Bearer {value}"}

    def cleanup(self) -> None:
        from app.auth.account_deletion import purge_user_storage

        for username in self.usernames:
            purge_user_storage(username)
        self.sqlite_engine.dispose()


def _verified(subject: str, email: str) -> VerifiedClerkIdentity:
    return VerifiedClerkIdentity._from_authoritative_verifier(
        issuer=ISSUER, subject=subject, verified_primary_email=email
    )


def _write_user_file(username: str, task_id: str, relative: str, data: bytes) -> str:
    root = get_user_app_dir(username, "tasks")
    path = f"{root}/{task_id}/{relative}"
    assert UniversalFileHandler.write_bytes(path, data, require_s3_sync=True)
    return path


def _write_chat_attachment(username: str, attachment_id: str, relative: str, data: bytes) -> str:
    root = get_user_app_dir(username, "chat_attachments")
    path = f"{root}/{attachment_id}/{relative}"
    assert UniversalFileHandler.write_bytes(path, data, require_s3_sync=True)
    return path


def _seed_alice_and_bob(env: ExportEnv) -> None:
    alice = env.alice
    bob = env.bob
    _write_user_file(alice.storage_owner_key, "task-a", "note.md", b"# Alice note\n\nprivate entropy\n")
    _write_user_file(
        alice.storage_owner_key,
        "task-a",
        "note_highlights.json",
        json.dumps(
            {"highlights": [{"id": "h1", "color": "yellow", "quote": "private entropy", "start": 8, "created_at": "2026-12-01T00:00:00Z"}]}
        ).encode(),
    )
    _write_user_file(alice.storage_owner_key, "task-a", "lecture.pdf", b"%PDF-alice-original")
    _write_user_file(alice.storage_owner_key, "task-a", "debug.txt", f"provider key {ALICE_SECRET}".encode())
    _write_user_file(
        alice.storage_owner_key, "task-a", ".artifacts/blobs/aa/artifact-blob", b"derived artifact bytes"
    )
    _write_user_file(
        alice.storage_owner_key, "task-a", ".artifacts/structured/note.final/note/v1.md", b"# derived"
    )
    _write_user_file(
        alice.storage_owner_key, "task-a", ".regenerate/run.json", b'{"steps": {"chapter:1": "regenerate"}}'
    )
    _write_user_file(
        alice.storage_owner_key, "task-a", ".regenerate/ch_01.md", b"## Intro\n\npaid chapter"
    )
    _write_user_file(alice.storage_owner_key, "task-a", ".note_steps/chapter/1.md", b"paid chapter")
    _write_chat_attachment(alice.storage_owner_key, "att-a", "content.txt", b"Alice attachment")
    _write_chat_attachment(
        alice.storage_owner_key,
        "att-a",
        "meta.json",
        json.dumps({"id": "att-a", "name": "alice.txt"}).encode(),
    )
    exports_dir = get_user_app_dir(alice.storage_owner_key, "exports")
    old_export = Path(exports_dir) / "previous.zip"
    old_export.write_bytes(b"old export")
    _write_user_file(bob.storage_owner_key, "task-b", "note.md", b"# Bob secret note\n")
    _write_user_file(bob.storage_owner_key, "task-b", "bob-only.pdf", b"%PDF-bob-only")
    _write_chat_attachment(bob.storage_owner_key, "att-b", "content.txt", b"Bob attachment")

    with SQLModelSession(env.sqlite_engine) as session:
        session.add(NoteFolder(id="folder-a", clerk_user_id=alice.subject, name="Alice Folder"))
        session.add(Course(id="course-a", clerk_user_id=alice.subject, name="Algebra"))
        session.add(Course(id="course-b", clerk_user_id=alice.subject, name="Geometry"))
        session.add(CoursePrerequisite(course_id="course-a", prerequisite_id="course-b"))
        session.add(
            TaskJob(
                id="task-a",
                clerk_user_id=alice.subject,
                type="notes",
                status="completed",
                folder_id="folder-a",
                course_id="course-a",
                display_name="Alice Note",
                original_filename="lecture.pdf",
            )
        )
        for subject in (alice.subject, bob.subject):
            session.add(
                KnowledgeSuggestionRow(
                    id=f"s-{subject}", clerk_user_id=subject, term="Heat", term_key="heat",
                    kind="concept", definition="Transfer of energy", source_task_id="task-a", aliases='["Q"]',
                )
            )
            session.add(
                KnowledgeNoteScanRow(
                    clerk_user_id=subject, task_id="task-a", seen='["digest"]',
                    meanings='{"q": "heat"}', pending='{"terms": ["Heat"]}',
                )
            )
        session.add(
            KnowledgePointRow(
                id="kp-a", clerk_user_id=alice.subject, term="Entropy", term_key="entropy"
            )
        )
        session.add(
            KnowledgePointRow(id="kp-b", clerk_user_id=alice.subject, term="Energy", term_key="energy")
        )
        session.add(
            KnowledgeRelationRow(
                from_id="kp-b", to_id="kp-a", kind="prerequisite", state="accepted", source="manual"
            )
        )
        session.add(
            KnowledgeRelationRow(
                from_id="kp-a",
                to_id="kp-b",
                kind="contains",
                state="rejected",
                source="model",
                confidence=40,
                quote="Entropy and energy.",
                quote_task_id="task-a",
            )
        )
        session.add(
            KnowledgeRelationTrash(
                id="krt-a",
                clerk_user_id=alice.subject,
                from_id="kp-a",
                to_id="kp-b",
                kind="similar",
                source="model",
                confidence=60,
                quote="Entropy is like energy.",
                quote_task_id="task-a",
                name="Entropy ↔ Energy",
            )
        )
        session.add(
            KnowledgeAnswerRow(
                id="ka-a",
                point_id="kp-a",
                clerk_user_id=alice.subject,
                question_type="choice",
                stem="What grows?",
                expected_answer="Entropy",
                user_answer="Entropy",
                correct=True,
                grade="good",
                fingerprint="fp-a",
                answered_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.add(NoteReadingProgressRow(clerk_user_id=alice.subject, task_id="task-a", furthest_permille=500))
        session.add(NoteReadingProgressRow(clerk_user_id=bob.subject, task_id="task-b"))
        session.add(NoteChapterProgressRow(clerk_user_id=alice.subject, task_id="task-a", chapter_index=1))
        session.flush()
        for owner, name in ((alice, "a"), (bob, "b")):
            session.add(
                NoteChapterReadRow(
                    clerk_user_id=owner.subject,
                    task_id=f"task-{name}",
                    read_no=5,
                    read_permille=500,
                    manual_complete=True,
                    origin_digest=f"origin-{name}",
                    outline='[["title", "digest"]]',
                )
            )
            session.add(
                QuizSetRow(
                    id=f"quiz-{name}",
                    clerk_user_id=owner.subject,
                    task_id=f"task-{name}",
                    chapter_index=0,
                    chapter_title=f"{owner.subject} chapter",
                    chapter_digest="digest",
                    placed_title=f"{owner.subject} chapter",
                    placed_digest="digest",
                    placed_outline='[["章节", "digest"]]',
                    example='{"stem": "例题", "steps": [], "answer": "1", "source_sentence": "原句"}',
                    model="model",
                )
            )
            session.add(
                QuizQuestionRow(
                    id=f"question-{name}",
                    set_id=f"quiz-{name}",
                    clerk_user_id=owner.subject,
                    task_id=f"task-{name}",
                    position=0,
                    stage="completion",
                    question_type="choice",
                    stem=f"{owner.subject} stem",
                    options='[{"label": "A", "text": "Entropy"}]',
                    expected_answer="A",
                    explanation="why",
                    key_points='["方向"]',
                    source_sentence="source",
                    source_start=0,
                    source_end=6,
                )
            )
            session.add(
                KnowledgeImportRow(
                    clerk_user_id=owner.subject,
                    import_id="import-1",
                    request_digest="digest",
                    result='{"created": 1, "updated": 0}',
                    created_at=datetime(2026, 12, 1, 9, 0, 0),
                )
            )
            session.add(
                KnowledgeChangeRow(
                    id=f"change-{name}",
                    clerk_user_id=owner.subject,
                    kind="edit",
                    name="Entropy",
                    payload='{"points": [{"id": "kp-a", "before": {"term": "Energy"}, "after": {"term": "Entropy"}}]}',
                    deleted_at=datetime(2026, 12, 1, 9, 30, 0),
                )
            )
        session.add(
            ChatConversation(
                id="conv-a",
                clerk_user_id=alice.subject,
                title="Alice Chat",
                resource_scope={"note_ids": ["task-a"], "course_ids": ["course-a"]},
                custom_instruction="Keep Alice answers concise",
            )
        )
        session.add(
            ChatUserInstruction(
                clerk_user_id=alice.subject,
                instruction="Alice default instruction",
            )
        )
        session.add(
            ChatMessage(
                id="msg-a",
                conversation_id="conv-a",
                clerk_user_id=alice.subject,
                role="user",
                content="Alice asks about entropy",
                extra_metadata={"tokens": 7},
            )
        )
        session.add(
            LLMProviderConfig(
                id="prov-a",
                clerk_user_id=alice.subject,
                provider_id="openai",
                display_name="Alice Provider",
                api_key=ALICE_SECRET,
                default_model="gpt-test",
                model_ids=["gpt-test"],
            )
        )
        for owner in (alice, bob):
            session.add(
                AccessTokenRow(
                    id=owner.subject, clerk_user_id=owner.subject, kind="personal", name="MCP",
                    token_hash="a" * 64 if owner == alice else "b" * 64, scopes=["notes:read"], write_tier="read",
                )
            )
        session.add(
            AgentProfileRow(
                clerk_user_id=alice.subject,
                profile_id="profile-a",
                name="Alice Profile",
                provider_id="pi",
                endpoint_id="prov-a",
                model="gpt-test",
                mode="fast",
                thinking="high",
                system_prompt="Be brief.",
            )
        )
        session.add(
            AgentProviderSettingsRow(
                clerk_user_id=alice.subject,
                provider_id="claude",
                enabled=False,
                hidden_models=["claude-hidden"],
                additional_models=["claude-added"],
            )
        )
        session.add(
            PurposeDefaultRow(
                clerk_user_id=alice.subject,
                purpose="chat",
                profile_id="profile-a",
            )
        )
        session.add(
            TranscriptionSettingsRow(
                clerk_user_id=alice.subject,
                endpoint_id="prov-a",
                model="whisper-large-v3",
                language="zh",
                chunk_seconds=120,
                parallel=4,
                timestamps="segment",
            )
        )
        session.add(
            NoteShare(
                source_task_id="task-a",
                owner_clerk_user_id=alice.subject,
                is_active=True,
                token="tok-a",
            )
        )
        session.add(
            TokenTransaction(
                clerk_user_id=alice.subject,
                amount=-50,
                transaction_type="document",
                description="Alice debit",
            )
        )
        session.add(
            UsageEvent(call_id="call-alice", clerk_user_id=alice.subject, purpose="chat", status="success")
        )
        session.add(UsageEvent(call_id="call-bob", clerk_user_id=bob.subject, purpose="chat", status="success"))
        # Bob's own rows must never enter Alice's archive.
        session.add(TaskJob(id="task-b", clerk_user_id=bob.subject, type="notes", status="completed"))
        session.add(
            ChatConversation(
                id="conv-b",
                clerk_user_id=bob.subject,
                title="Bob Chat",
                resource_scope={"note_ids": ["task-b"], "course_ids": []},
                custom_instruction="Keep Bob answers private",
            )
        )
        session.add(
            ChatUserInstruction(
                clerk_user_id=bob.subject,
                instruction="Bob default instruction",
            )
        )
        session.add(
            ChatMessage(
                id="msg-b",
                conversation_id="conv-b",
                clerk_user_id=bob.subject,
                role="user",
                content="Bob private question",
            )
        )
        session.add(
            LLMProviderConfig(
                id="prov-b",
                clerk_user_id=bob.subject,
                provider_id="openai",
                display_name="Bob Provider",
                api_key=BOB_SECRET,
                default_model="bob-model",
            )
        )
        session.add(
            AgentProfileRow(
                clerk_user_id=bob.subject,
                profile_id="profile-b",
                name="Second Profile",
                provider_id="pi",
                endpoint_id="prov-b",
                model="bob-model",
            )
        )
        session.add(
            AgentProviderSettingsRow(
                clerk_user_id=bob.subject,
                provider_id="codex",
                hidden_models=["bob-hidden"],
            )
        )
        session.add(
            PurposeDefaultRow(
                clerk_user_id=bob.subject,
                purpose="translation",
                profile_id="profile-b",
            )
        )
        session.add(
            TranscriptionSettingsRow(
                clerk_user_id=bob.subject,
                endpoint_id="prov-b",
                model="mistral-model",
            )
        )
        session.add(
            NoteShare(
                source_task_id="task-b",
                owner_clerk_user_id=bob.subject,
                is_active=True,
                token="tok-b",
            )
        )
        session.add(
            TokenTransaction(
                clerk_user_id=bob.subject,
                amount=777,
                transaction_type="subscription",
                description="Bob credit",
            )
        )
        session.add(
            ArtifactRow(
                id="artifact-alice",
                workspace=f"users/{alice.storage_owner_key}/tasks/task-a",
                kind="note.final",
                key="note",
                version=1,
                content_ref={"type": "structured", "path": ".artifacts/structured/note.final/note/v1.md"},
                schema_version=1,
                status="accepted",
                created_at=datetime(2026, 12, 1, 9, 0, 0),
                updated_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.add(
            ArtifactHeadRow(
                workspace=f"users/{alice.storage_owner_key}/tasks/task-a",
                kind="note.final",
                key="note",
                artifact_id="artifact-alice",
                version=1,
                updated_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.add(
            ArtifactRow(
                id="artifact-bob",
                workspace=f"users/{bob.storage_owner_key}/tasks/task-b",
                kind="note.final",
                key="note",
                version=1,
                content_ref={"type": "structured", "path": ".artifacts/structured/note.final/note/v1.md"},
                schema_version=1,
                status="accepted",
                created_at=datetime(2026, 12, 1, 9, 0, 0),
                updated_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.add(
            ArtifactHeadRow(
                workspace=f"users/{bob.storage_owner_key}/tasks/task-b",
                kind="note.final",
                key="note",
                artifact_id="artifact-bob",
                version=1,
                updated_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.commit()


@pytest.fixture
def accounts_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> ExportEnv:
    create_sqlite_schema(tmp_path / "export.sqlite3")
    sqlite_engine = create_engine(
        f"sqlite:///{tmp_path / 'export.sqlite3'}",
        connect_args={"check_same_thread": False},
    )
    maker = sessionmaker(bind=sqlite_engine, class_=SQLModelSession, expire_on_commit=False)
    store = SqlAlchemyAccountStore(
        maker, configured_issuer=ISSUER, initial_token_balance=Decimal("1000")
    )
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "test-secret-account-export")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: store)
    monkeypatch.setattr(account_export, "engine", sqlite_engine)
    monkeypatch.setattr(task_service, "engine", sqlite_engine)

    alice = store.sync_verified(_verified("user_alice", "alice@example.test"))
    bob = store.sync_verified(_verified("user_bob", "bob@example.test"))
    env = ExportEnv(
        store=store,
        sqlite_engine=sqlite_engine,
        alice=alice,
        bob=bob,
        usernames=[alice.storage_owner_key, bob.storage_owner_key],
    )
    try:
        yield env
    finally:
        env.cleanup()


@pytest.fixture
def export_env(accounts_env: ExportEnv) -> ExportEnv:
    _seed_alice_and_bob(accounts_env)
    return accounts_env


def _zip_names(data: bytes) -> set[str]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return set(archive.namelist())


def _zip_read(data: bytes, path: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return archive.read(path)


def _built_bytes(built: account_export.BuiltExport) -> bytes:
    with open(built.path, "rb") as handle:
        data = handle.read()
    os.unlink(built.path)
    return data


def _assert_presigned_location(location: str, *, expected_expires: int = 60) -> None:
    lowered = location.lower()
    assert "response-content-disposition" in lowered
    assert "attachment" in lowered
    query = parse_qs(urlsplit(location).query)
    keys = {key.lower(): values for key, values in query.items()}
    assert "signature" in keys or "x-amz-signature" in keys
    if "x-amz-expires" in keys:
        assert keys["x-amz-expires"] == [str(expected_expires)]
    else:
        assert "expires" in keys
        assert abs(int(keys["expires"][0]) - int(time.time())) <= expected_expires + 5


def _stored_archive_bytes(username: str, export_id: str) -> bytes | None:
    path = account_export.export_archive_path(username, export_id)
    if use_object_storage():
        storage = S3Service()
        for key in UniversalFileHandler._s3_key_candidates(path):
            data = storage.get_object_bytes(key, strict=True)
            if data is not None:
                return data
        return None
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return None


def test_export_archive_contains_only_owner_data_and_redacts_provider_keys(
    export_env: ExportEnv,
) -> None:
    built = account_export.build_export_archive(export_env.alice, export_id="export-direct")
    data = _built_bytes(built)

    names = _zip_names(data)
    assert "manifest.json" in names
    assert "account.json" in names
    assert "notes/task-a/note.md" in names
    assert "files/tasks/task-a/lecture.pdf" in names
    assert "files/tasks/task-a/debug.txt" in names
    assert "files/tasks/task-a/note_highlights.json" in names
    assert "chat/attachments/att-a/content.txt" in names
    assert "chat/attachments/att-a/meta.json" in names
    assert not any(name.startswith("files/exports/") for name in names)
    assert not any(".artifacts" in name for name in names)
    assert not any(".regenerate" in name for name in names)
    assert not any(".note_steps" in name for name in names)
    assert not any("task-b" in name for name in names)
    assert not any("att-b" in name for name in names)
    assert not any("conv-b" in name for name in names)

    manifest = json.loads(_zip_read(data, "manifest.json"))
    assert manifest["manifest_version"] == account_export.ACCOUNT_EXPORT_MANIFEST_VERSION
    assert manifest["export_id"] == "export-direct"
    assert manifest["counts"]["notes"] == 1
    assert manifest["counts"]["files"] == 3
    assert manifest["counts"]["courses"] == 2
    assert manifest["counts"]["course_prerequisites"] == 1
    assert manifest["counts"]["knowledge_points"] == 2
    assert manifest["counts"]["knowledge_suggestions"] == 1
    assert manifest["counts"]["knowledge_note_scans"] == 1
    assert manifest["counts"]["knowledge_answers"] == 1
    assert manifest["counts"]["knowledge_imports"] == 1
    assert manifest["counts"]["knowledge_changes"] == 1
    assert manifest["counts"]["chapter_reads"] == 1
    assert manifest["counts"]["quiz_sets"] == 1
    assert manifest["counts"]["quiz_questions"] == 1
    assert manifest["counts"]["knowledge_relations"] == 2
    knowledge = json.loads(_zip_read(data, "data/knowledge.json"))
    assert all(point["aliases"] == [] for point in knowledge["points"])
    assert [item["aliases"] for item in knowledge["suggestions"]] == [["Q"]]
    assert [(scan["seen"], scan["meanings"], scan["pending"]) for scan in knowledge["note_scans"]] == [
        (["digest"], {"q": "heat"}, {"terms": ["Heat"]})
    ]
    assert [
        (row["task_id"], row["read_no"], row["chapter_index"], row["read_permille"], row["manual_complete"],
         row["origin_digest"], row["outline"]) for row in knowledge["chapter_reads"]
    ] == [("task-a", 5, None, 500, True, "origin-a", [["title", "digest"]])]
    assert [
        (row["id"], row["example"]["stem"], row["placed_outline"]) for row in knowledge["quiz_sets"]
    ] == [("quiz-a", "例题", '[["章节", "digest"]]')]
    assert [(row["id"], row["options"], row["key_points"]) for row in knowledge["quiz_questions"]] == [
        ("question-a", [{"label": "A", "text": "Entropy"}], ["方向"])
    ]
    assert [(row["import_id"], row["result"]) for row in knowledge["imports"]] == [
        ("import-1", {"created": 1, "updated": 0})
    ]
    assert [
        (row["id"], row["kind"], row["name"], row["payload"]) for row in knowledge["changes"]
    ] == [
        (
            "change-a",
            "edit",
            "Entropy",
            {"points": [{"id": "kp-a", "before": {"term": "Energy"}, "after": {"term": "Entropy"}}]},
        )
    ]
    exported = [(row["from_id"], row["to_id"], row["kind"], row["state"]) for row in knowledge["relations"]]
    assert exported == [("kp-a", "kp-b", "contains", "rejected"), ("kp-b", "kp-a", "prerequisite", "accepted")]
    assert [row["quote"] for row in knowledge["relations"]] == ["Entropy and energy.", None]
    assert [(row["name"], row["quote"]) for row in knowledge["relation_trash"]] == [
        ("Entropy ↔ Energy", "Entropy is like energy.")
    ]
    assert manifest["counts"]["conversations"] == 1
    assert manifest["counts"]["chat_messages"] == 1
    assert manifest["counts"]["chat_user_instructions"] == 1
    assert manifest["counts"]["chat_attachments"] == 2
    assert manifest["counts"]["providers"] == 1
    assert manifest["counts"]["profiles"] == 1
    assert manifest["counts"]["provider_settings"] == 1
    assert manifest["counts"]["purpose_defaults"] == 1
    assert manifest["counts"]["transcription_settings"] == 1
    assert manifest["counts"]["shares"] == 1
    assert manifest["counts"]["billing"] == 2
    assert manifest["counts"]["usage_events"] == 1
    assert [row["call_id"] for row in json.loads(_zip_read(data, "data/usage.json"))] == ["call-alice"]
    assert manifest["counts"]["artifacts"] == 1
    assert any(section["key"] == "billing" for section in manifest["sections"])
    artifacts_doc = json.loads(_zip_read(data, "data/artifacts.json"))
    assert [row["id"] for row in artifacts_doc["artifacts"]] == ["artifact-alice"]

    providers = json.loads(_zip_read(data, "data/providers.json"))
    assert manifest["counts"]["access_tokens"] == 1
    token = providers["access_tokens"][0]
    assert token["id"] == export_env.alice.subject
    assert token["token_hash"] == "[redacted]"
    assert token["scopes"] == ["notes:read"]
    assert providers["providers"][0]["api_key"] == "[redacted]"
    assert providers["providers"][0]["display_name"] == "Alice Provider"
    assert [
        (
            row["profile_id"],
            row["name"],
            row["provider_id"],
            row["endpoint_id"],
            row["model"],
            row["mode"],
            row["thinking"],
            row["system_prompt"],
        )
        for row in providers["profiles"]
    ] == [("profile-a", "Alice Profile", "pi", "prov-a", "gpt-test", "fast", "high", "Be brief.")]
    assert [
        (row["provider_id"], row["enabled"], row["hidden_models"], row["additional_models"])
        for row in providers["provider_settings"]
    ] == [("claude", False, ["claude-hidden"], ["claude-added"])]
    assert [(row["purpose"], row["profile_id"]) for row in providers["defaults"]] == [
        ("chat", "profile-a")
    ]
    assert [
        (
            row["clerk_user_id"],
            row["endpoint_id"],
            row["model"],
            row["language"],
            row["chunk_seconds"],
            row["parallel"],
            row["timestamps"],
        )
        for row in providers["transcription_settings"]
    ] == [(export_env.alice.subject, "prov-a", "whisper-large-v3", "zh", 120, 4, "segment")]
    billing = json.loads(_zip_read(data, "data/billing.json"))
    assert {row["transaction_type"] for row in billing} == {"signup", "document"}
    chat = json.loads(_zip_read(data, "data/chat.json"))
    assert [row["content"] for row in chat["messages"]] == ["Alice asks about entropy"]
    assert chat["messages"][0]["extra_metadata"] == {"tokens": 7}
    assert chat["conversations"][0]["resource_scope"] == {
        "note_ids": ["task-a"],
        "course_ids": ["course-a"],
    }
    assert chat["conversations"][0]["custom_instruction"] == "Keep Alice answers concise"
    assert [row["instruction"] for row in chat["user_instructions"]] == ["Alice default instruction"]
    assert json.loads(_zip_read(data, "account.json"))["email"] == "alice@example.test"

    archive_text = b"\n".join(
        _zip_read(data, name) for name in sorted(names)
    ).decode("utf-8", errors="ignore")
    assert ALICE_SECRET not in archive_text
    assert BOB_SECRET not in archive_text
    assert "Bob" not in archive_text
    assert "profile-b" not in archive_text
    assert "bob-hidden" not in archive_text
    assert "codex" not in archive_text


def test_export_archive_includes_plugin_documents_without_internal_artifact_files(
    accounts_env: ExportEnv,
) -> None:
    alice = accounts_env.alice
    username = alice.storage_owner_key
    _write_user_file(username, "task-a", "note.md", b"# Alice note\n")
    with SQLModelSession(engine) as session:
        session.add(
            AuthUser(
                clerk_user_id=alice.subject,
                username=username,
                email=None,
                role="user",
                token_balance=0,
            )
        )
        session.commit()
    user = CurrentUser(clerk_user_id=alice.subject, username=username, role="user")
    document = plugin_documents.put(
        user,
        "plugin.puzzle.cards",
        "entropy",
        {"title": "Entropy card", "markdown": "# Entropy\n\nBody\n", "data": {"review": 1}},
        ["note:task-a"],
        0,
    )
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        session.add(
            PluginDocumentRow(
                id=document["id"],
                clerk_user_id=alice.subject,
                kind="plugin.puzzle.cards",
                key="entropy",
                name="Entropy card",
            )
        )
        session.flush()
        session.add(
            PluginDocumentLinkRow(
                document_id=document["id"], target_type="note", target_id="task-a"
            )
        )
        session.commit()
    try:
        built = account_export.build_export_archive(alice, export_id="export-plugin-doc")
        data = _built_bytes(built)
    finally:
        get_artifact_store().delete_workspaces([f"users/{username}/plugin_documents"])
        with SQLModelSession(engine) as session:
            session.execute(
                sql_delete(PluginDocumentLinkRow).where(
                    PluginDocumentLinkRow.document_id == document["id"]
                )
            )
            session.execute(sql_delete(PluginDocumentRow).where(PluginDocumentRow.id == document["id"]))
            session.execute(sql_delete(AuthUser).where(AuthUser.clerk_user_id == alice.subject))
            session.commit()

    names = _zip_names(data)
    plugin_paths = {name for name in names if name.startswith("plugin_documents/")}
    assert plugin_paths == {
        "plugin_documents/puzzle/cards/entropy.md",
        "plugin_documents/puzzle/cards/entropy.json",
    }
    assert not any(".artifacts" in name for name in names)
    assert not any(name.startswith("files/plugin_documents/") for name in names)
    assert _zip_read(data, "plugin_documents/puzzle/cards/entropy.md") == b"# Entropy\n\nBody\n"
    exported_json = json.loads(_zip_read(data, "plugin_documents/puzzle/cards/entropy.json"))
    assert exported_json == {
        "title": "Entropy card",
        "markdown": "# Entropy\n\nBody\n",
        "data": {"review": 1},
        "links": ["note:task-a"],
        "deleted": False,
    }
    manifest = json.loads(_zip_read(data, "manifest.json"))
    assert manifest["counts"]["plugin_documents"] == 1
    assert manifest["counts"]["plugin_document_links"] == 1
    assert manifest["counts"]["plugin_document_files"] == 2
    stored = json.loads(_zip_read(data, "data/plugin_documents.json"))
    assert [row["id"] for row in stored["documents"]] == [document["id"]]
    assert [
        (row["document_id"], row["target_type"], row["target_id"]) for row in stored["links"]
    ] == [(document["id"], "note", "task-a")]


def test_export_route_flow_reuses_in_flight_task_and_consumes_link_once(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    dispatch_calls: list[str] = []

    def recording_dispatch(*, task_id: str) -> None:
        dispatch_calls.append(task_id)

    monkeypatch.setattr(account_export, "dispatch_account_export", recording_dispatch)
    assert use_object_storage() is True
    client = TestClient(app)
    alice_headers = export_env.token(export_env.alice)
    first = client.post("/api/account/export", headers=alice_headers)
    second = client.post("/api/account/export", headers=alice_headers)

    assert first.status_code == 202
    assert second.status_code == 202
    first_body = first.json()
    second_body = second.json()
    assert first_body["existing"] is False
    assert second_body["existing"] is True
    assert second_body["task_id"] == first_body["task_id"]
    assert dispatch_calls == [first_body["task_id"]]
    export_env.task_ids.append(first_body["task_id"])

    account_export.run_account_export(first_body["task_id"])

    finished = account_export.task_manager.get_task(first_body["task_id"])
    assert finished is not None and finished.status == account_export.TaskStatus.COMPLETED
    export_id = finished.result["export_id"]
    username = export_env.alice.storage_owner_key
    assert not os.path.exists(account_export.export_archive_path(username, export_id))
    assert list(Path(get_data_dir()).glob(".account-export-*")) == []
    assert _stored_archive_bytes(username, export_id) is not None
    summary = client.get(f"/api/account/exports/{export_id}", headers=alice_headers)
    assert summary.status_code == 200
    assert summary.json()["downloaded"] is False
    assert summary.json()["counts"]["notes"] == 1
    assert (
        client.get(f"/api/account/exports/{export_id}", headers=export_env.token(export_env.bob)).status_code
        == 404
    )
    assert (
        client.post(
            f"/api/account/exports/{export_id}/download-link",
            headers=export_env.token(export_env.bob),
        ).status_code
        == 404
    )

    link = client.post(f"/api/account/exports/{export_id}/download-link", headers=alice_headers)
    assert link.status_code == 200
    url = link.json()["url"]
    assert url.startswith(f"/api/account/exports/{export_id}/download?token=")
    download = client.get(url, follow_redirects=False)
    assert download.status_code == 302
    location = download.headers["location"]
    _assert_presigned_location(location)
    assert download.headers["cache-control"] == "no-store"
    assert download.headers["x-content-type-options"] == "nosniff"
    assert "attachment;" in download.headers["content-disposition"]

    replayed = client.get(url)
    assert replayed.status_code == 410
    assert client.post(
        f"/api/account/exports/{export_id}/download-link", headers=alice_headers
    ).status_code == 410
    consumed = client.get(f"/api/account/exports/{export_id}", headers=alice_headers)
    assert consumed.json()["downloaded"] is True


def test_failed_export_start_is_retryable(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    attempts = {"count": 0}

    def flaky_dispatch(*, task_id: str) -> None:
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("broker unavailable")

    monkeypatch.setattr(account_export, "dispatch_account_export", flaky_dispatch)
    client = TestClient(app)
    headers = accounts_env.token(accounts_env.alice)

    failed = client.post("/api/account/export", headers=headers)
    assert failed.status_code == 500
    assert "Failed to start account data export" in failed.json()["detail"]

    with SQLModelSession(accounts_env.sqlite_engine) as session:
        jobs = session.exec(
            select(TaskJob).where(
                TaskJob.clerk_user_id == accounts_env.alice.subject,
                TaskJob.type == "account_export",
            )
        ).all()
        assert len(jobs) == 1
        accounts_env.task_ids.append(jobs[0].id)
        assert jobs[0].status == account_export.TaskStatus.FAILED.value

    retried = client.post("/api/account/export", headers=headers)
    assert retried.status_code == 202
    assert retried.json()["existing"] is False
    accounts_env.task_ids.append(retried.json()["task_id"])
    assert attempts["count"] == 2


def test_failed_export_generation_leaves_no_archive_and_can_be_regenerated(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    original_build = account_export.build_export_archive
    calls = {"count": 0}

    def flaky_build(account: Any, *, export_id: str, on_progress: Any = None) -> Any:
        calls["count"] += 1
        if calls["count"] == 1:
            raise RuntimeError("storage read failed")
        return original_build(account, export_id=export_id, on_progress=on_progress)

    monkeypatch.setattr(account_export, "build_export_archive", flaky_build)
    first = account_export.start_export(accounts_env.alice.subject)
    accounts_env.task_ids.append(first.task_id)
    account_export.run_account_export(first.task_id)

    failed = account_export.task_manager.get_task(first.task_id)
    assert failed is not None and failed.status == account_export.TaskStatus.FAILED
    assert failed.error_message == account_export.EXPORT_GENERIC_ERROR_MESSAGE
    assert failed.error_message != "storage read failed"
    assert failed.result is not None and failed.result["error_code"] == "export_failed"
    assert _stored_archive_bytes(accounts_env.alice.storage_owner_key, first.task_id) is None
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        assert session.exec(select(AccountExport)).all() == []

    second = account_export.start_export(accounts_env.alice.subject)
    assert second.existing is False
    assert second.task_id != first.task_id
    accounts_env.task_ids.append(second.task_id)
    account_export.run_account_export(second.task_id)
    completed = account_export.task_manager.get_task(second.task_id)
    assert completed is not None and completed.status == account_export.TaskStatus.COMPLETED
    assert completed.result["export_id"]


def test_download_link_rejects_wrong_token_and_expires(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = datetime(2026, 12, 1, 10, 0, 0)
    monkeypatch.setattr(account_export, "_utc_now", lambda: now)
    record = accounts_env.store.create_export(
        export_id="export-link",
        task_id="task-link",
        issuer=accounts_env.alice.issuer,
        subject=accounts_env.alice.subject,
        username=accounts_env.alice.storage_owner_key,
        file_name="export.zip",
        size_bytes=4,
        manifest_version=1,
        counts={},
        created_at=now,
        completed_at=now,
        expires_at=now + timedelta(days=7),
    )
    assert account_export.write_export_archive(
        accounts_env.alice.storage_owner_key, "export-link", b"zip!"
    )
    client = TestClient(app)
    headers = accounts_env.token(accounts_env.alice)

    link = client.post("/api/account/exports/export-link/download-link", headers=headers)
    assert link.status_code == 200
    url = link.json()["url"]
    bad = client.get("/api/account/exports/export-link/download?token=wrong")
    assert bad.status_code == 403

    monkeypatch.setattr(account_export, "_utc_now", lambda: now + timedelta(minutes=16))
    expired = client.get(url)
    assert expired.status_code == 410
    with pytest.raises(account_export.ExportGoneError):
        account_export.validate_download_token(record, "token", now=now + timedelta(days=8))


class _PagedDataApiTransaction:
    def __init__(self, total_rows: int, max_rows_per_response: int) -> None:
        self._total_rows = total_rows
        self._max_rows = max_rows_per_response
        self.queries: list[tuple[int, int]] = []

    def query(self, _sql: str, parameters: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        params = parameters or {}
        limit = int(params["limit"])
        offset = int(params["offset"])
        self.queries.append((limit, offset))
        if limit > self._max_rows:
            raise DataApiResponseTooLargeError("response exceeds the Data API limit")
        end = min(offset + limit, self._total_rows)
        return [{"id": index} for index in range(offset, end)]


def test_data_api_export_query_pages_when_responses_are_too_large() -> None:
    transaction = _PagedDataApiTransaction(total_rows=250, max_rows_per_response=100)
    query = ScopeQuery(
        table="knowledge_points",
        document="data/knowledge.json",
        field="points",
        count_key="knowledge_points",
        order_by="created_at, id",
    )

    rows = account_export._paged_rows(
        transaction,
        query,
        {"subject": "user_alice"},
        data_api=True,
    )

    assert [row["id"] for row in rows] == list(range(250))
    assert transaction.queries == [(200, 0), (100, 0), (100, 100), (100, 200)]


def test_data_api_export_query_raises_when_a_single_row_is_too_large() -> None:
    transaction = _PagedDataApiTransaction(total_rows=2, max_rows_per_response=0)
    query = ScopeQuery(
        table="notes",
        document="data/notes.json",
        field="tasks",
        count_key="tasks",
        order_by="id",
        data_api_sql="SELECT * FROM notes WHERE clerk_user_id = :subject",
    )

    with pytest.raises(DataApiResponseTooLargeError):
        account_export._paged_rows(transaction, query, {"subject": "user_alice"}, data_api=True)
    assert transaction.queries[-1][0] == 1


def test_export_artifact_rows_use_literal_workspace_prefix(accounts_env: ExportEnv) -> None:
    underscore_raw = accounts_env.store.sync_verified(_verified("user_ab", "a_b@example.test"))
    other_raw = accounts_env.store.sync_verified(_verified("user_axb", "axb@example.test"))
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        assert session.get(AuthUser, underscore_raw.subject) is not None
        assert session.get(AuthUser, other_raw.subject) is not None
        session.get(AuthUser, underscore_raw.subject).username = "a_b"
        session.get(AuthUser, other_raw.subject).username = "axb"
        session.commit()
    underscore = accounts_env.store.get(ISSUER, underscore_raw.subject)
    other = accounts_env.store.get(ISSUER, other_raw.subject)
    assert underscore is not None and other is not None
    _write_user_file(underscore.storage_owner_key, "task-1", "note.md", b"# underscore\n")
    _write_user_file(other.storage_owner_key, "task-1", "note.md", b"# other\n")
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        for account, value in ((underscore, "a_b"), (other, "axb")):
            workspace = f"users/{account.storage_owner_key}/tasks/task-1"
            session.add(
                ArtifactRow(
                    id=f"artifact-{value}",
                    workspace=workspace,
                    kind="note.final",
                    key="note",
                    version=1,
                    content_ref={"type": "structured", "path": ".artifacts/x.json"},
                    schema_version=1,
                    status="accepted",
                    created_at=datetime(2026, 12, 1, 9, 0, 0),
                    updated_at=datetime(2026, 12, 1, 9, 0, 0),
                )
            )
            session.add(
                ArtifactHeadRow(
                    workspace=workspace,
                    kind="note.final",
                    key="note",
                    artifact_id=f"artifact-{value}",
                    version=1,
                    updated_at=datetime(2026, 12, 1, 9, 0, 0),
                )
            )
        session.commit()

    built = account_export.build_export_archive(underscore, export_id="export-ab")
    data = _built_bytes(built)
    artifacts_doc = json.loads(_zip_read(data, "data/artifacts.json"))
    assert [row["id"] for row in artifacts_doc["artifacts"]] == ["artifact-a_b"]
    assert isinstance(artifacts_doc["artifacts"][0]["content_ref"], dict)


def test_legacy_task_layout_maps_to_the_notes_category() -> None:
    logical = account_export._s3_logical("alice", "users/alice/task/legacy-note/note.md")
    local_logical = account_export._logical_from_local("task/legacy-note/note.md", legacy=False)

    assert logical == "tasks/legacy-note/note.md"
    assert local_logical == "tasks/legacy-note/note.md"
    assert account_export._archive_path_for(logical) == ("notes/legacy-note/note.md", "notes")
    assert account_export._archive_path_for("tasks/legacy-note/note_highlights.json") == (
        "files/tasks/legacy-note/note_highlights.json",
        "files",
    )
    assert account_export._archive_path_for("tasks/legacy-note/.artifacts/blobs/aa/blob") == ("", "skipped")
    assert account_export._skipped_logical("tasks/legacy-note/.artifacts/blobs/aa/blob") is True


def test_chat_attachment_layout_maps_to_the_chat_attachments_category() -> None:
    assert account_export._s3_logical(
        "alice", "users/alice/chat_attachments/att-1/meta.json"
    ) == "chat_attachments/att-1/meta.json"
    assert account_export._logical_from_local(
        "chat_attachments/att-1/content.txt", legacy=False
    ) == "chat_attachments/att-1/content.txt"
    assert account_export._archive_path_for("chat_attachments/att-1/content.txt") == (
        "chat/attachments/att-1/content.txt",
        "chat_attachments",
    )
    assert account_export._archive_path_for("chat_attachments/att-1/meta.json") == (
        "chat/attachments/att-1/meta.json",
        "chat_attachments",
    )


def test_cancelled_export_task_is_not_reused(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    monkeypatch.setattr(job_operations, "stop_dispatched_task", lambda *args, **kwargs: "celery_task")
    client = TestClient(app)
    headers = accounts_env.token(accounts_env.alice)

    first = client.post("/api/account/export", headers=headers)
    assert first.status_code == 202
    first_id = first.json()["task_id"]
    accounts_env.task_ids.append(first_id)

    cancelled = client.post(f"/api/file_parser/task/{first_id}/cancel", headers=headers)
    assert cancelled.status_code == 200
    stored = account_export.task_manager.get_task(first_id)
    assert stored is not None and stored.status == account_export.TaskStatus.CANCELLED

    second = client.post("/api/account/export", headers=headers)
    assert second.status_code == 202
    second_id = second.json()["task_id"]
    accounts_env.task_ids.append(second_id)
    assert second_id != first_id
    assert second.json()["existing"] is False


def test_purge_expired_exports_removes_archive_and_record(accounts_env: ExportEnv) -> None:
    now = datetime(2026, 12, 1, 10, 0, 0)
    username = accounts_env.alice.storage_owner_key
    accounts_env.store.create_export(
        export_id="export-old",
        task_id="task-export-old",
        issuer=accounts_env.alice.issuer,
        subject=accounts_env.alice.subject,
        username=username,
        file_name="old.zip",
        size_bytes=3,
        manifest_version=1,
        counts={},
        created_at=now,
        completed_at=now,
        expires_at=now + timedelta(days=1),
    )
    accounts_env.store.create_export(
        export_id="export-future",
        task_id="task-export-future",
        issuer=accounts_env.alice.issuer,
        subject=accounts_env.alice.subject,
        username=username,
        file_name="future.zip",
        size_bytes=6,
        manifest_version=1,
        counts={},
        created_at=now,
        completed_at=now,
        expires_at=now + timedelta(days=8),
    )
    assert account_export.write_export_archive(username, "export-old", b"old")
    assert account_export.write_export_archive(username, "export-future", b"future")

    purged = account_export.purge_expired_exports(
        now=now + timedelta(days=2), store=accounts_env.store
    )

    assert purged == 1
    assert accounts_env.store.get_export("export-old") is None
    assert _stored_archive_bytes(username, "export-old") is None
    assert accounts_env.store.get_export("export-future") is not None
    assert _stored_archive_bytes(username, "export-future") == b"future"


def test_failed_completion_removes_orphan_export_record(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    original_update = task_service.task_manager.update_task_status

    def explode_on_completion(
        task_id: str, status: account_export.TaskStatus, *args: Any, **kwargs: Any
    ) -> bool:
        if status == account_export.TaskStatus.COMPLETED:
            raise RuntimeError("task store unavailable")
        return original_update(task_id, status, *args, **kwargs)

    monkeypatch.setattr(task_service.task_manager, "update_task_status", explode_on_completion)
    started = account_export.start_export(export_env.alice.subject)
    export_env.task_ids.append(started.task_id)

    account_export.run_account_export(started.task_id)

    with SQLModelSession(export_env.sqlite_engine) as session:
        assert session.exec(select(AccountExport)).all() == []
    exports_dir = Path(get_user_app_dir(export_env.alice.storage_owner_key, "exports"))
    assert sorted(path.name for path in exports_dir.glob("*.zip")) == ["previous.zip"]


def test_local_download_streams_file_without_object_redirect(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_routes, "use_object_storage", lambda: False)
    monkeypatch.setattr(account_export, "use_object_storage", lambda: False)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    record = accounts_env.store.create_export(
        export_id="export-local-stream",
        task_id="task-local-stream",
        issuer=accounts_env.alice.issuer,
        subject=accounts_env.alice.subject,
        username=accounts_env.alice.storage_owner_key,
        file_name="local export.zip",
        size_bytes=5,
        manifest_version=1,
        counts={},
        created_at=now,
        completed_at=now,
        expires_at=now + timedelta(days=7),
    )
    assert account_export.write_export_archive(accounts_env.alice.storage_owner_key, record.id, b"local")
    client = TestClient(app)
    headers = accounts_env.token(accounts_env.alice)
    link = client.post(f"/api/account/exports/{record.id}/download-link", headers=headers)
    url = link.json()["url"]

    response = client.get(url, follow_redirects=False)

    assert response.status_code == 200
    assert response.content == b"local"
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert "attachment;" in response.headers["content-disposition"]
    assert client.get(url).status_code == 410


def test_export_scrubs_secret_split_across_chunks_and_preserves_binary(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "use_object_storage", lambda: False)
    monkeypatch.setattr(account_export, "STREAM_CHUNK_SIZE", 4)
    task_root = Path(get_user_app_dir(export_env.alice.storage_owner_key, "tasks")) / "scrub-task"
    task_root.mkdir(parents=True, exist_ok=True)
    secret = ALICE_SECRET.encode()
    (task_root / "cross.txt").write_bytes(b"prefix " + secret + b" suffix")
    (task_root / "binary.bin").write_bytes(b"\x89PNG\r\n\x1a\n\xff\xfe" + secret + b"\x00\xff")
    (task_root / "short.txt").write_bytes(b"the key is in the monkey")
    with SQLModelSession(export_env.sqlite_engine) as session:
        session.add(
            LLMProviderConfig(
                id="prov-short",
                clerk_user_id=export_env.alice.subject,
                provider_id="custom",
                display_name="Short Key Provider",
                api_key="key",
                default_model="short-model",
            )
        )
        session.commit()

    built = account_export.build_export_archive(export_env.alice, export_id="export-split-secret")
    try:
        with zipfile.ZipFile(built.path) as archive:
            cross = archive.read("files/tasks/scrub-task/cross.txt")
            binary = archive.read("files/tasks/scrub-task/binary.bin")
            short = archive.read("files/tasks/scrub-task/short.txt")
            providers = json.loads(archive.read("data/providers.json"))
    finally:
        os.unlink(built.path)

    assert ALICE_SECRET.encode() not in cross
    assert cross == b"prefix [redacted] suffix"
    assert ALICE_SECRET.encode() not in binary
    assert binary == b"\x89PNG\r\n\x1a\n\xff\xfe[redacted]\x00\xff"
    assert short == b"the key is in the monkey"
    assert next(row for row in providers["providers"] if row["id"] == "prov-short")["api_key"] == "[redacted]"


def test_export_too_large_task_reports_explicit_user_error(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    monkeypatch.setattr(account_export, "MAX_EXPORT_SOURCE_BYTES", 1)
    _write_user_file(accounts_env.alice.storage_owner_key, "task-a", "note.md", b"# Alice note\n")
    started = account_export.start_export(accounts_env.alice.subject)
    accounts_env.task_ids.append(started.task_id)

    account_export.run_account_export(started.task_id)

    failed = account_export.task_manager.get_task(started.task_id)
    assert failed is not None and failed.status == account_export.TaskStatus.FAILED
    assert failed.error_message == account_export.EXPORT_TOO_LARGE_MESSAGE
    assert failed.result is not None and failed.result["error_code"] == "export_too_large"
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        assert session.exec(select(AccountExport)).all() == []


def test_a_stale_export_task_does_not_block_a_new_one(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    started = account_export.start_export(accounts_env.alice.subject)
    accounts_env.task_ids.append(started.task_id)
    account_export.task_manager.update_task_status(
        started.task_id, account_export.TaskStatus.PROCESSING
    )
    stale = datetime.now(timezone.utc).replace(tzinfo=None) - account_export.IN_FLIGHT_WINDOW - timedelta(seconds=1)
    with SQLModelSession(accounts_env.sqlite_engine) as session:
        job = session.get(TaskJob, started.task_id)
        assert job is not None
        job.updated_at = stale
        session.add(job)
        session.commit()

    assert account_export.find_in_flight_export(accounts_env.alice.subject) is None
    second = account_export.start_export(accounts_env.alice.subject)
    accounts_env.task_ids.append(second.task_id)
    assert second.task_id != started.task_id
    assert second.existing is False


def test_store_export_archive_removes_temp_file_when_upload_fails(
    accounts_env: ExportEnv, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(account_export, "use_object_storage", lambda: True)
    monkeypatch.setattr(S3Service, "upload_file", lambda *args, **kwargs: False)
    source = tmp_path / ".account-export-upload-fail.zip"
    source.write_bytes(b"pending archive")

    with pytest.raises(RuntimeError):
        account_export.store_export_archive(
            accounts_env.alice.storage_owner_key, "export-upload-fail", str(source)
        )
    assert not source.exists()


def test_store_export_archive_removes_temp_file_when_local_move_fails(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(account_export, "use_object_storage", lambda: False)
    source = tmp_path / ".account-export-move-fail.zip"
    source.write_bytes(b"pending archive")

    def fail_replace(_source: str, _destination: str) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(
        account_export,
        "os",
        SimpleNamespace(
            makedirs=os.makedirs,
            path=os.path,
            remove=os.remove,
            replace=fail_replace,
        ),
    )

    with pytest.raises(OSError):
        account_export.store_export_archive(
            export_env.alice.storage_owner_key, "export-move-fail", str(source)
        )
    assert not source.exists()


def test_run_account_export_cleans_stale_orphan_temp_files(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(account_export, "dispatch_account_export", lambda *, task_id: None)
    data_root = Path(get_data_dir())
    stale = data_root / ".account-export-stale.zip"
    fresh = data_root / ".account-export-fresh.zip"
    unrelated = data_root / "unrelated.tmp"
    stale.write_bytes(b"stale")
    fresh.write_bytes(b"fresh")
    unrelated.write_bytes(b"other")
    old_timestamp = time.time() - account_export.IN_FLIGHT_WINDOW.total_seconds() - 1
    os.utime(stale, (old_timestamp, old_timestamp))
    os.utime(unrelated, (old_timestamp, old_timestamp))
    started = account_export.start_export(export_env.alice.subject)
    export_env.task_ids.append(started.task_id)
    try:
        account_export.run_account_export(started.task_id)

        assert not stale.exists()
        assert fresh.exists()
        assert unrelated.exists()
        completed = account_export.task_manager.get_task(started.task_id)
        assert completed is not None and completed.status == account_export.TaskStatus.COMPLETED
    finally:
        for path in (stale, fresh, unrelated):
            path.unlink(missing_ok=True)


def test_export_route_rejects_a_record_from_another_issuer(
    export_env: ExportEnv, monkeypatch: pytest.MonkeyPatch
) -> None:
    created_at = datetime(2026, 12, 1, 9, 0, 0)
    record = AccountExportRecord(
        id="export-cross-issuer",
        task_id="task-cross-issuer",
        clerk_user_id="user_alice",
        issuer="https://issuer-b.test",
        username=export_env.alice.storage_owner_key,
        file_name="cross.zip",
        size_bytes=10,
        manifest_version=1,
        counts={},
        created_at=created_at,
        completed_at=created_at,
        expires_at=created_at + timedelta(days=7),
        download_token_hash=None,
        download_token_expires_at=None,
        downloaded_at=None,
    )

    class _Store:
        def get_export(self, export_id: str) -> AccountExportRecord | None:
            return record if export_id == record.id else None

    monkeypatch.setattr(account_routes, "get_lifecycle_store", lambda: _Store())
    current = CurrentUser(
        clerk_user_id=record.clerk_user_id,
        username=record.username,
        role="user",
        issuer="https://issuer-a.test",
        email="alice@example.test",
    )

    with pytest.raises(HTTPException) as exc:
        account_routes._owned_export(current, record.id)
    assert exc.value.status_code == 404


def test_export_and_delete_artifact_rows_use_literal_workspace_prefix(export_env: ExportEnv) -> None:
    underscore_raw = export_env.store.sync_verified(_verified("user_ab", "a_b@example.test"))
    other_raw = export_env.store.sync_verified(_verified("user_axb", "axb@example.test"))
    with SQLModelSession(export_env.sqlite_engine) as session:
        assert session.get(AuthUser, underscore_raw.subject) is not None
        assert session.get(AuthUser, other_raw.subject) is not None
        session.get(AuthUser, underscore_raw.subject).username = "a_b"
        session.get(AuthUser, other_raw.subject).username = "axb"
        session.commit()
    underscore = export_env.store.get(ISSUER, underscore_raw.subject)
    other = export_env.store.get(ISSUER, other_raw.subject)
    assert underscore is not None and other is not None
    _write_user_file(underscore.storage_owner_key, "task-1", "note.md", b"# underscore\n")
    _write_user_file(other.storage_owner_key, "task-1", "note.md", b"# other\n")
    with SQLModelSession(export_env.sqlite_engine) as session:
        for account, value in ((underscore, "a_b"), (other, "axb")):
            workspace = f"users/{account.storage_owner_key}/tasks/task-1"
            session.add(
                ArtifactRow(
                    id=f"artifact-{value}",
                    workspace=workspace,
                    kind="note.final",
                    key="note",
                    version=1,
                    content_ref={"type": "structured", "path": ".artifacts/x.json"},
                    schema_version=1,
                    status="accepted",
                    created_at=datetime(2026, 12, 1, 9, 0, 0),
                    updated_at=datetime(2026, 12, 1, 9, 0, 0),
                )
            )
            session.add(
                ArtifactHeadRow(
                    workspace=workspace,
                    kind="note.final",
                    key="note",
                    artifact_id=f"artifact-{value}",
                    version=1,
                    updated_at=datetime(2026, 12, 1, 9, 0, 0),
                )
            )
        session.commit()

    built = account_export.build_export_archive(underscore, export_id="export-ab")
    data = _built_bytes(built)
    artifacts_doc = json.loads(_zip_read(data, "data/artifacts.json"))
    assert [row["id"] for row in artifacts_doc["artifacts"]] == ["artifact-a_b"]
    assert isinstance(artifacts_doc["artifacts"][0]["content_ref"], dict)
    query = next(
        query
        for section in ACCOUNT_DATA_SCOPE
        if section.key == "artifacts"
        for query in section.export_queries
    )
    decoded = account_export._decode_row(
        query,
        {
            "content_ref": json.dumps({"type": "structured"}),
            "validation_report": json.dumps({"ok": True}),
            "input_lineage": json.dumps({"inputs": []}),
        },
    )
    assert decoded["content_ref"] == {"type": "structured"}
    assert decoded["validation_report"] == {"ok": True}
    assert decoded["input_lineage"] == {"inputs": []}
