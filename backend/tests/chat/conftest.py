"""Shared fixtures for chat scope, attachment and instruction tests."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete as sql_delete
from sqlmodel import Session

from app.auth.local_mode import ensure_local_user
from app.auth.service import create_access_token
from app.chat import attachments as attachment_store
from app.chat import routes as chat_routes
from app.chat import scope as chat_scope
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    ChatConversation,
    ChatMessage,
    ChatUserInstruction,
    Course,
    LLMProviderConfig,
    PlatformProviderConfig,
    TaskJob,
    TokenTransaction,
)
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.main import app
from app.shared.path_helper import UniversalFileHandler
from tests.conftest import create_user, delete_user


@dataclass
class ChatAccount:
    clerk_id: str
    username: str
    client: TestClient


@dataclass
class ChatProviderStub:
    config: EndpointRuntimeConfig
    service: MagicMock
    get_endpoint_config: MagicMock
    get_service_for_config: MagicMock


class LocalChatStorage:
    """User app and task files rooted in a temporary directory for chat tests."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def app_path(self, username: str, subdir: str = "") -> str:
        return str(self.root / "users" / username / subdir.strip("/"))

    def app_dir(self, username: str, subdir: str = "") -> str:
        path = Path(self.app_path(username, subdir))
        path.mkdir(parents=True, exist_ok=True)
        return str(path)

    def task_dir(self, username: str, task_id: str) -> Path:
        path = self.root / "users" / username / "tasks" / task_id
        path.mkdir(parents=True, exist_ok=True)
        return path

    def write_note(self, username: str, task_id: str, content: str, filename: str = "note.md") -> Path:
        path = self.task_dir(username, task_id) / filename
        path.write_text(content, encoding="utf-8")
        return path


@pytest.fixture
def chat_storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[LocalChatStorage]:
    storage = LocalChatStorage(tmp_path)

    def write_file(path: str, content: str, encoding: str = "utf-8", *, require_s3_sync: bool = False) -> bool:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding=encoding)
        return True

    def write_bytes(
        path: str,
        data: bytes,
        content_type: str | None = None,
        *,
        require_s3_sync: bool = False,
    ) -> bool:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return True

    def read_file(path: str, encoding: str = "utf-8", *, strict: bool = False) -> str | None:
        try:
            return Path(path).read_text(encoding=encoding)
        except FileNotFoundError:
            return None

    def read_bytes(path: str, *, local_first: bool = False, strict: bool = False) -> bytes | None:
        try:
            return Path(path).read_bytes()
        except FileNotFoundError:
            return None

    def read_range(path: str, start: int, end: int, chunk_size: int = 64 * 1024):
        if end < start:
            return iter(())
        try:
            data = Path(path).read_bytes()
        except FileNotFoundError:
            return iter(())
        return iter([data[start : end + 1]])

    def getsize(path: str) -> int | None:
        try:
            return Path(path).stat().st_size
        except OSError:
            return None

    def exists(path: str) -> bool:
        return Path(path).exists()

    def get_file_info(path: str, *, strict: bool = False) -> dict | None:
        try:
            stat = Path(path).stat()
        except OSError:
            return None
        return {"size": stat.st_size, "modified_at": stat.st_mtime}

    def list_tree(dir_path: str) -> list[str]:
        root = Path(dir_path)
        if not root.exists():
            return []
        return sorted(
            str(path.relative_to(root)).replace("\\", "/")
            for path in root.rglob("*")
            if path.is_file() and not path.is_symlink()
        )

    def remove(path: str, *, strict: bool = False) -> bool:
        try:
            Path(path).unlink()
        except FileNotFoundError:
            pass
        return True

    def app_dir(subdir: str = "") -> str:
        path = storage.root / subdir.strip("/")
        path.mkdir(parents=True, exist_ok=True)
        return str(path)

    monkeypatch.setattr(UniversalFileHandler, "write_file", staticmethod(write_file))
    monkeypatch.setattr(UniversalFileHandler, "write_bytes", staticmethod(write_bytes))
    monkeypatch.setattr(UniversalFileHandler, "read_file", staticmethod(read_file))
    monkeypatch.setattr(UniversalFileHandler, "read_bytes", staticmethod(read_bytes))
    monkeypatch.setattr(UniversalFileHandler, "read_range", staticmethod(read_range))
    monkeypatch.setattr(UniversalFileHandler, "getsize", staticmethod(getsize))
    monkeypatch.setattr(UniversalFileHandler, "exists", staticmethod(exists))
    monkeypatch.setattr(UniversalFileHandler, "get_file_info", staticmethod(get_file_info))
    monkeypatch.setattr(UniversalFileHandler, "list_tree", staticmethod(list_tree))
    monkeypatch.setattr(UniversalFileHandler, "remove", staticmethod(remove))
    monkeypatch.setattr(attachment_store, "get_user_app_path", storage.app_path)
    monkeypatch.setattr(chat_scope, "resolve_user_task_folder", lambda username, task_id: str(storage.task_dir(username, task_id)))
    from app.auth import account_deletion

    monkeypatch.setattr(account_deletion, "get_data_dir", lambda: str(storage.root))
    yield storage


@pytest.fixture
def chat_accounts() -> Iterator[tuple[ChatAccount, ChatAccount]]:
    names = [f"chat_scope_{uuid.uuid4().hex[:10]}" for _ in range(2)]
    accounts: list[ChatAccount] = []
    for name in names:
        clerk_id = create_user(name)
        client = TestClient(app)
        client.cookies.set(
            settings.AUTH_COOKIE_NAME,
            create_access_token(clerk_user_id=clerk_id, username=name),
        )
        accounts.append(ChatAccount(clerk_id=clerk_id, username=name, client=client))
    yield accounts[0], accounts[1]
    owners = [account.clerk_id for account in accounts]
    with Session(engine) as session:
        session.execute(sql_delete(TokenTransaction).where(TokenTransaction.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(ChatUserInstruction).where(ChatUserInstruction.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(ChatMessage).where(ChatMessage.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(ChatConversation).where(ChatConversation.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(TaskJob).where(TaskJob.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(Course).where(Course.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.commit()
    for name in names:
        delete_user(name)


CHAT_TEST_MODELS = [
    "gpt-4o-mini",
    "gpt-3.5-turbo",
    "gpt-5",
    "gpt-6-luna",
    "claude-opus-5-5",
    "glm-5.3-flash",
    "model-b",
    "model-c",
    "test-model",
]


@pytest.fixture
def local_chat_account(chat_accounts, self_hosted_edition, monkeypatch):
    """Run a chat account as the single self-hosted local user so its endpoints apply."""
    owner, _ = chat_accounts
    monkeypatch.setattr(settings, "LOCAL_USER_CLERK_ID", owner.clerk_id)
    monkeypatch.setattr(settings, "LOCAL_USER_USERNAME", owner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_DISPLAY_NAME", owner.username)
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")
    monkeypatch.setattr(settings, "LOCAL_USER_TOKEN_BALANCE", 1_000_000.0)
    ensure_local_user()
    return owner


@pytest.fixture
def chat_platform(configured_platform_provider):
    """A hosted platform endpoint that lists every model used by the chat scenarios."""
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        assert row is not None
        row.model_ids = sorted(set(row.model_ids or []) | set(CHAT_TEST_MODELS))
        session.commit()
    return configured_platform_provider


@pytest.fixture
def chat_provider(monkeypatch: pytest.MonkeyPatch) -> ChatProviderStub:
    config = EndpointRuntimeConfig(
        endpoint_id="builtin",
        display_name="builtin",
        driver="openai_chat",
        base_url="https://api.example.test/v1",
        models_url="",
        api_key="test-key",
        default_model="gpt-4o-mini",
        model_ids=["gpt-4o-mini", "gpt-3.5-turbo"],
        is_active=True,
    )
    service = MagicMock()
    stub = ChatProviderStub(
        config=config,
        service=service,
        get_endpoint_config=MagicMock(side_effect=lambda *_args, **_kwargs: config),
        get_service_for_config=MagicMock(side_effect=lambda *_args, **_kwargs: service),
    )
    monkeypatch.setattr(chat_routes.gpt_handler, "get_endpoint_config", stub.get_endpoint_config)
    monkeypatch.setattr(chat_routes, "get_chat_service_for_config", stub.get_service_for_config)
    monkeypatch.setattr(chat_routes, "_generate_title_with_fallback", lambda _ctx, _message: "Chat title")
    return stub
