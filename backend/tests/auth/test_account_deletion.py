"""Self-service account deletion: re-auth, grace period, session revocation and hard purge."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlmodel import Session, select

from app.auth import account_deletion
from app.auth import runtime as auth_runtime
from app.auth import service as auth_service
from app.auth.account_store import SqlAlchemyAccountStore, VerifiedClerkIdentity
from app.auth.dependencies import CurrentUser
from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db_models import (
    ArtifactHeadRow,
    ArtifactRow,
    AuthUser,
    ChatConversation,
    ChatMessage,
    ChatUserInstruction,
    NoteShare,
    PluginDocumentLinkRow,
    PluginDocumentRow,
    TaskJob,
)
from app.main import app
from app.notes import search_index
from app.shared.path_helper import UniversalFileHandler, get_data_dir
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_dir
from tests.auth.test_account_store_contract import _data_api_harness, create_sqlite_schema
from tests.auth.test_account_store_contract import _verified as _contract_verified

ISSUER = "https://clerk.test"
EMAIL = "ada@example.test"


@dataclass
class DeletionEnv:
    store: SqlAlchemyAccountStore
    sqlite_engine: Any
    account: Any

    def token(self, account: Any | None = None) -> dict[str, str]:
        target = account or self.account
        value = create_access_token(
            target.subject,
            target.storage_owner_key,
            target.role,
            session_version=target.session_version,
        )
        return {"Authorization": f"Bearer {value}"}

    def cleanup(self) -> None:
        account_deletion.purge_user_storage(self.account.storage_owner_key)
        self.sqlite_engine.dispose()


def _identity() -> VerifiedClerkIdentity:
    return VerifiedClerkIdentity._from_authoritative_verifier(
        issuer=ISSUER, subject="user_ada", verified_primary_email=EMAIL
    )


@pytest.fixture
def deletion_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> DeletionEnv:
    create_sqlite_schema(tmp_path / "deletion.sqlite3")
    sqlite_engine = create_engine(
        f"sqlite:///{tmp_path / 'deletion.sqlite3'}",
        connect_args={"check_same_thread": False},
    )
    maker = sessionmaker(bind=sqlite_engine, class_=Session, expire_on_commit=False)
    store = SqlAlchemyAccountStore(
        maker, configured_issuer=ISSUER, initial_token_balance=Decimal("1000")
    )
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", ISSUER)
    monkeypatch.setattr(settings, "SECRET_KEY", "test-secret-account-deletion")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: store)
    account = store.sync_verified(_identity())
    env = DeletionEnv(store=store, sqlite_engine=sqlite_engine, account=account)
    try:
        yield env
    finally:
        env.cleanup()


def test_deletion_requires_matching_confirmation(deletion_env: DeletionEnv) -> None:
    client = TestClient(app)
    headers = deletion_env.token()

    wrong = client.post("/api/account/deletion", headers=headers, json={"confirmation": "nope"})
    missing = client.post("/api/account/deletion", headers=headers, json={})

    assert wrong.status_code == 400
    assert missing.status_code == 422
    unchanged = deletion_env.store.get(ISSUER, deletion_env.account.subject)
    assert unchanged is not None
    assert unchanged.deletion_requested_at is None
    assert unchanged.deletion_purge_after is None
    assert unchanged.session_version == deletion_env.account.session_version
    assert client.get("/api/account/deletion", headers=headers).status_code == 200

    scheduled = client.post(
        "/api/account/deletion",
        headers=headers,
        json={"confirmation": deletion_env.account.storage_owner_key},
    )

    assert scheduled.status_code == 200
    updated = deletion_env.store.get(ISSUER, deletion_env.account.subject)
    assert updated is not None and updated.deletion_requested_at is not None
    cancelled = client.post("/api/account/deletion/cancel", headers=deletion_env.token(updated))
    assert cancelled.status_code == 200
    assert cancelled.json() == {"scheduled": False}


def test_deletion_expired_account_cannot_authenticate_or_cancel(
    deletion_env: DeletionEnv,
) -> None:
    account = deletion_env.account
    current = CurrentUser(
        clerk_user_id=account.subject,
        username=account.storage_owner_key,
        role=account.role,
        issuer=ISSUER,
        email=EMAIL,
    )
    old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=8)
    updated = account_deletion.schedule_deletion(current, EMAIL, store=deletion_env.store, now=old)
    assert updated is not None
    headers = deletion_env.token(updated)
    client = TestClient(app)

    assert client.get("/api/auth/me", headers=headers).status_code == 401
    assert client.get("/api/account/deletion", headers=headers).status_code == 401
    assert client.post("/api/account/deletion/cancel", headers=headers).status_code == 401
    with pytest.raises(account_deletion.DeletionExpiredError):
        account_deletion.cancel_deletion(current, store=deletion_env.store)


def test_schedule_revokes_sessions_and_shares_then_cancel_restores_access(
    deletion_env: DeletionEnv,
) -> None:
    with Session(deletion_env.sqlite_engine) as session:
        session.add(
            NoteShare(
                source_task_id="shared-note",
                owner_clerk_user_id=deletion_env.account.subject,
                is_active=True,
                token="share-token",
            )
        )
        session.commit()
    client = TestClient(app)
    old_headers = deletion_env.token()

    scheduled = client.post(
        "/api/account/deletion", headers=old_headers, json={"confirmation": EMAIL.upper()}
    )

    assert scheduled.status_code == 200
    body = scheduled.json()
    assert body["scheduled"] is True
    requested_at = datetime.fromisoformat(body["requested_at"].rstrip("Z"))
    purge_after = datetime.fromisoformat(body["purge_after"].rstrip("Z"))
    assert purge_after - requested_at == timedelta(days=7)
    assert "swllm_access_token" in scheduled.headers.get("set-cookie", "")
    assert "Max-Age=0" in scheduled.headers.get("set-cookie", "")
    with Session(deletion_env.sqlite_engine) as session:
        share = session.get(NoteShare, "shared-note")
        assert share is not None and share.is_active is False

    assert client.get("/api/auth/me", headers=old_headers).status_code == 401
    assert client.get("/api/account/deletion", headers=old_headers).status_code == 401

    relogged = deletion_env.store.get(ISSUER, deletion_env.account.subject)
    assert relogged is not None
    assert relogged.session_version == deletion_env.account.session_version + 1
    new_headers = deletion_env.token(relogged)
    status = client.get("/api/account/deletion", headers=new_headers)
    assert status.status_code == 200
    assert status.json()["scheduled"] is True
    assert status.json()["days_left"] == 7
    me = client.get("/api/auth/me", headers=new_headers)
    assert me.status_code == 200
    assert me.json()["deletion_purge_after"] == body["purge_after"]

    cancelled = client.post("/api/account/deletion/cancel", headers=new_headers)
    assert cancelled.status_code == 200
    assert cancelled.json() == {"scheduled": False}
    cancelled_account = deletion_env.store.get(ISSUER, deletion_env.account.subject)
    assert cancelled_account is not None
    assert cancelled_account.deletion_requested_at is None
    assert cancelled_account.deletion_purge_after is None
    assert cancelled_account.session_version == relogged.session_version
    with Session(deletion_env.sqlite_engine) as session:
        share = session.get(NoteShare, "shared-note")
        assert share is not None and share.is_active is True
    # The session created before the deletion request stays revoked after cancel.
    assert client.get("/api/auth/me", headers=old_headers).status_code == 401
    assert client.get("/api/account/deletion", headers=new_headers).json()["scheduled"] is False
    assert client.get("/api/auth/me", headers=new_headers).json()["deletion_purge_after"] is None


def test_expired_deletion_hard_deletes_rows_and_storage_objects(
    deletion_env: DeletionEnv, fake_clerk_identity_deleter: Any
) -> None:
    account = deletion_env.account
    username = account.storage_owner_key
    task_root = get_user_app_dir(username, "tasks")
    local_file = f"{task_root}/note-delete/note.md"
    assert UniversalFileHandler.write_bytes(local_file, b"# Delete me\n", require_s3_sync=True)
    storage = S3Service()
    assert storage.list_files(prefix=f"users/{username}/tasks/note-delete/")
    search_index.upsert_note(username, "note-delete", "note.md", "delete me private text")
    attachments_root = Path(get_user_app_dir(username, "chat_attachments")) / "att-delete"
    attachments_root.mkdir(parents=True, exist_ok=True)
    assert UniversalFileHandler.write_bytes(
        str(attachments_root / "content.txt"), b"delete attachment", require_s3_sync=True
    )
    with Session(deletion_env.sqlite_engine) as session:
        session.add(TaskJob(id="note-delete", clerk_user_id=account.subject, type="notes", status="completed"))
        session.add(ChatConversation(id="conv-delete", clerk_user_id=account.subject, title="Delete"))
        session.add(
            ChatMessage(
                id="msg-delete",
                conversation_id="conv-delete",
                clerk_user_id=account.subject,
                role="user",
                content="delete",
            )
        )
        session.add(ChatUserInstruction(clerk_user_id=account.subject, instruction="Delete style"))
        for artifact_id, workspace in (
            ("artifact-delete", f"users/{username}/tasks/note-delete"),
            ("artifact-other", "users/someone-else/tasks/keep-me"),
        ):
            session.add(
                ArtifactRow(
                    id=artifact_id,
                    workspace=workspace,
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
                workspace=f"users/{username}/tasks/note-delete",
                kind="note.final",
                key="note",
                artifact_id="artifact-delete",
                version=1,
                updated_at=datetime(2026, 12, 1, 9, 0, 0),
            )
        )
        session.commit()

    current = CurrentUser(
        clerk_user_id=account.subject,
        username=username,
        role=account.role,
        issuer=ISSUER,
        email=EMAIL,
    )
    old = datetime.utcnow() - timedelta(days=8)
    account_deletion.schedule_deletion(current, EMAIL, store=deletion_env.store, now=old)

    outcome = account_deletion.purge_due_deletions(store=deletion_env.store)

    assert outcome.purged == 1
    assert outcome.failed == 0
    assert fake_clerk_identity_deleter.deleted == [account.subject]
    assert deletion_env.store.get(ISSUER, account.subject) is None
    assert not os.path.exists(f"{get_data_dir()}/users/{username}")
    assert storage.list_files(prefix=f"users/{username}/") == []
    assert not attachments_root.exists()
    with Session(deletion_env.sqlite_engine) as session:
        assert session.get(TaskJob, "note-delete") is None
        assert session.get(ChatConversation, "conv-delete") is None
        assert session.get(ChatMessage, "msg-delete") is None
        assert session.get(ChatUserInstruction, account.subject) is None
        assert session.get(ArtifactRow, "artifact-delete") is None
        assert session.get(ArtifactRow, "artifact-other") is not None


def test_expired_deletion_removes_plugin_documents_and_their_files(
    deletion_env: DeletionEnv, fake_clerk_identity_deleter: Any
) -> None:
    account = deletion_env.account
    username = account.storage_owner_key
    plugin_root = get_user_app_dir(username, "plugin_documents")
    content_file = f"{plugin_root}/.artifacts/structured/plugin.puzzle.cards/guide/v1.json"
    assert UniversalFileHandler.write_bytes(content_file, b'{"title": "Guide"}', require_s3_sync=True)
    with Session(deletion_env.sqlite_engine) as session:
        session.add(
            PluginDocumentRow(
                id="doc-delete",
                clerk_user_id=account.subject,
                kind="plugin.puzzle.cards",
                key="guide",
                name="Guide",
            )
        )
        session.flush()
        session.add(
            PluginDocumentLinkRow(
                document_id="doc-delete", target_type="note", target_id="note-delete"
            )
        )
        session.add(
            PluginDocumentRow(
                id="doc-keep",
                clerk_user_id="user_kept",
                kind="plugin.puzzle.cards",
                key="keep",
                name="Keep",
            )
        )
        session.commit()

    current = CurrentUser(
        clerk_user_id=account.subject,
        username=username,
        role=account.role,
        issuer=ISSUER,
        email=EMAIL,
    )
    old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=8)
    account_deletion.schedule_deletion(current, EMAIL, store=deletion_env.store, now=old)

    outcome = account_deletion.purge_due_deletions(store=deletion_env.store)

    assert outcome.purged == 1
    assert outcome.failed == 0
    assert deletion_env.store.get(ISSUER, account.subject) is None
    assert not os.path.exists(plugin_root)
    assert S3Service().list_files(prefix=f"users/{username}/plugin_documents/") == []
    with Session(deletion_env.sqlite_engine) as session:
        assert session.get(PluginDocumentRow, "doc-delete") is None
        assert session.exec(select(PluginDocumentLinkRow)).all() == []
        assert session.get(PluginDocumentRow, "doc-keep") is not None


def test_delete_artifact_rows_uses_literal_workspace_prefix(deletion_env: DeletionEnv) -> None:
    underscore = deletion_env.store.sync_verified(
        VerifiedClerkIdentity._from_authoritative_verifier(
            issuer=ISSUER, subject="user_ab", verified_primary_email="a_b@example.test"
        )
    )
    other = deletion_env.store.sync_verified(
        VerifiedClerkIdentity._from_authoritative_verifier(
            issuer=ISSUER, subject="user_axb", verified_primary_email="axb@example.test"
        )
    )
    with Session(deletion_env.sqlite_engine) as session:
        session.get(AuthUser, underscore.subject).username = "a_b"
        session.get(AuthUser, other.subject).username = "axb"
        session.commit()
    underscore = deletion_env.store.get(ISSUER, underscore.subject)
    other = deletion_env.store.get(ISSUER, other.subject)
    assert underscore is not None and other is not None
    assert underscore.storage_owner_key == "a_b" and other.storage_owner_key == "axb"
    with Session(deletion_env.sqlite_engine) as session:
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

    assert deletion_env.store.delete_by_storage_owner_key(ISSUER, "a_b")

    with Session(deletion_env.sqlite_engine) as session:
        assert session.get(ArtifactRow, "artifact-a_b") is None
        assert session.get(ArtifactRow, "artifact-axb") is not None
        remaining_heads = session.exec(select(ArtifactHeadRow)).all()
        assert [head.workspace for head in remaining_heads] == [
            "users/axb/tasks/task-1"
        ]


def test_admin_delete_in_local_mode_uses_local_issuer(
    deletion_env: DeletionEnv,
    monkeypatch: pytest.MonkeyPatch,
    fake_clerk_identity_deleter: Any,
) -> None:
    monkeypatch.setattr(settings, "APP_MODE", "local")
    maker = sessionmaker(
        bind=deletion_env.sqlite_engine, class_=Session, expire_on_commit=False
    )
    local_store = SqlAlchemyAccountStore(
        maker, configured_issuer="local", initial_token_balance=Decimal("0")
    )
    with Session(deletion_env.sqlite_engine) as session:
        session.add(
            AuthUser(
                clerk_user_id=settings.LOCAL_USER_CLERK_ID,
                username=settings.LOCAL_USER_USERNAME,
                email=None,
                role="user",
                token_balance=0,
            )
        )
        session.commit()
    monkeypatch.setattr(account_deletion, "get_lifecycle_store", lambda: local_store)

    assert auth_service.delete_user(settings.LOCAL_USER_USERNAME) is True
    assert local_store.get_by_storage_owner_key("local", settings.LOCAL_USER_USERNAME) is None
    assert fake_clerk_identity_deleter.deleted == []


def test_schedule_rejects_account_with_legacy_recovery_claim(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = _data_api_harness(tmp_path / "legacy-schedule.sqlite3")
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "CLERK_ISSUER", "https://clerk.test")
    monkeypatch.setattr(settings, "SECRET_KEY", "test-secret-legacy-schedule")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(auth_runtime, "get_account_store", lambda: harness.store)
    account = harness.store.sync_verified(_contract_verified(subject="user_claimed"))
    assert harness.claim_legacy_namespace is not None
    harness.claim_legacy_namespace(account.subject)
    token = create_access_token(
        account.subject,
        account.storage_owner_key,
        account.role,
        session_version=account.session_version,
    )
    headers = {"Authorization": f"Bearer {token}"}
    client = TestClient(app)

    response = client.post(
        "/api/account/deletion",
        headers=headers,
        json={"confirmation": account.verified_email_normalized},
    )

    assert response.status_code == 409
    assert "legacy recovery claim" in response.json()["detail"]
    remaining = harness.store.get("https://clerk.test", account.subject)
    assert remaining is not None
    assert remaining.deletion_requested_at is None
    assert remaining.deletion_purge_after is None
    assert remaining.session_version == account.session_version


def test_clerk_identity_failure_keeps_account_scheduled_for_retry(
    deletion_env: DeletionEnv,
    monkeypatch: pytest.MonkeyPatch,
    fake_clerk_identity_deleter: Any,
) -> None:
    account = deletion_env.account
    current = CurrentUser(
        clerk_user_id=account.subject,
        username=account.storage_owner_key,
        role=account.role,
        issuer=ISSUER,
        email=EMAIL,
    )
    old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=8)
    account_deletion.schedule_deletion(current, EMAIL, store=deletion_env.store, now=old)
    fake_clerk_identity_deleter.failure = RuntimeError("clerk unavailable")
    monkeypatch.setattr(
        account_deletion, "purge_user_storage", lambda _username: None
    )

    records: list[Any] = []
    handler = logging.Handler()
    handler.emit = records.append
    account_deletion.logger.addHandler(handler)
    try:
        first = account_deletion.purge_due_deletions(store=deletion_env.store)
    finally:
        account_deletion.logger.removeHandler(handler)

    assert first.purged == 0
    assert first.failed == 1
    assert deletion_env.store.get(ISSUER, account.subject) is not None
    assert fake_clerk_identity_deleter.deleted == []
    assert any(getattr(record, "event_action", None) == "identity_delete" for record in records)

    fake_clerk_identity_deleter.failure = None
    monkeypatch.setattr(
        account_deletion,
        "purge_user_storage",
        lambda _username: None,
    )
    second = account_deletion.purge_due_deletions(store=deletion_env.store)

    assert second.purged == 1
    assert second.failed == 0
    assert fake_clerk_identity_deleter.deleted == [account.subject]
    assert deletion_env.store.get(ISSUER, account.subject) is None
