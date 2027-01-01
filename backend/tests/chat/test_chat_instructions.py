"""Custom chat instructions: per-user CRUD, precedence, provider injection and Data API storage."""

from __future__ import annotations

import uuid
from contextlib import contextmanager
from pathlib import Path

import pytest
from sqlmodel import Session

from app.chat import instructions as instruction_service
from app.chat.instructions import (
    CHAT_SOURCE_NAMING_RULE,
    CHAT_SYSTEM_RULES,
    DEFAULT_CHAT_INSTRUCTION,
    compose_chat_system_prompt,
)
from app.chat.turn_prompt import BASE_SYSTEM_PROMPT
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import ChatUserInstruction
from app.persistence import chat_instructions as data_api_instructions
from app.persistence.data_api import _UUID_STRING
from tests.chat.test_chat_api import ask
from tests.learning.conftest import scratch_data_api_database

pytestmark = pytest.mark.usefixtures("chat_platform")


SQL_DIRECTORY = Path(__file__).parents[2] / "app" / "persistence" / "sql"
DATA_API_MIGRATIONS = [
    SQL_DIRECTORY / "0007_chat_conversations.sql",
    SQL_DIRECTORY / "0017_chat_conversation_model.sql",
    SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
    SQL_DIRECTORY / "0028_chat_message_branches.sql",
    SQL_DIRECTORY / "0029_chat_message_feedback.sql",
    SQL_DIRECTORY / "0036_chat_scope_instructions.sql",
]


class _HintedTransaction:
    def __init__(self, transaction) -> None:
        self._transaction = transaction

    @staticmethod
    def _hinted(parameters):
        return {
            name: uuid.UUID(value) if isinstance(value, str) and _UUID_STRING.fullmatch(value) else value
            for name, value in (parameters or {}).items()
        }

    def query(self, sql, parameters=None):
        return self._transaction.query(sql, self._hinted(parameters))

    def execute(self, sql, parameters=None):
        return self._transaction.execute(sql, self._hinted(parameters))


class _HintedDatabase:
    def __init__(self, database) -> None:
        self._database = database

    @contextmanager
    def transaction(self):
        with self._database.transaction() as transaction:
            yield _HintedTransaction(transaction)


def _system_content(stub) -> str:
    return stub.service.events.call_args.args[0]["system"]


def test_instruction_endpoint_defaults_to_professor_and_round_trips(chat_accounts):
    owner, _ = chat_accounts

    initial = owner.client.get("/api/chat/instruction")
    assert initial.status_code == 200
    assert initial.json() == {
        "instruction": DEFAULT_CHAT_INSTRUCTION,
        "default_instruction": DEFAULT_CHAT_INSTRUCTION,
        "is_custom": False,
        "max_length": 4000,
    }

    saved = owner.client.put("/api/chat/instruction", json={"instruction": "  Answer like a pirate.  "})
    assert saved.status_code == 200
    assert saved.json()["instruction"] == "Answer like a pirate."
    assert saved.json()["is_custom"] is True
    assert owner.client.get("/api/chat/instruction").json()["instruction"] == "Answer like a pirate."

    updated = owner.client.put("/api/chat/instruction", json={"instruction": "Use brief notes."})
    assert updated.json()["instruction"] == "Use brief notes."
    with Session(engine) as session:
        stored = session.get(ChatUserInstruction, owner.clerk_id)
        assert stored is not None and stored.instruction == "Use brief notes."

    cleared = owner.client.delete("/api/chat/instruction")
    assert cleared.status_code == 200
    assert cleared.json()["instruction"] == DEFAULT_CHAT_INSTRUCTION
    assert cleared.json()["is_custom"] is False
    assert owner.client.get("/api/chat/instruction").json()["is_custom"] is False


@pytest.mark.parametrize(
    "instruction",
    ["", "   ", "x" * 4001],
)
def test_instruction_endpoint_rejects_empty_and_too_long(chat_accounts, instruction):
    owner, _ = chat_accounts

    response = owner.client.put("/api/chat/instruction", json={"instruction": instruction})

    assert response.status_code == 422
    assert owner.client.get("/api/chat/instruction").json()["is_custom"] is False


def test_custom_instruction_is_injected_into_provider_system_message(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    owner.client.put("/api/chat/instruction", json={"instruction": "Speak in bullet points."})

    response = ask(owner, chat_provider, message="Hello", model="gpt-4o-mini")

    assert response.status == "completed", response.result
    assert _system_content(chat_provider) == f"Speak in bullet points.\n\n{BASE_SYSTEM_PROMPT}\n\n{CHAT_SYSTEM_RULES}"

    chat_provider.service.events.reset_mock()
    override = ask(owner, chat_provider, message="Hello", model="gpt-4o-mini", custom_instruction="One word answers.")

    assert override.status == "completed", override.result
    content = _system_content(chat_provider)
    assert content.startswith("One word answers.\n\n")
    assert "Speak in bullet points." not in content


def test_system_prompt_keeps_rules_after_instruction_and_names_sources_only_when_present():
    assert compose_chat_system_prompt("Be brief.", guidance="Use steps.") == (
        f"Be brief.\n\nUse steps.\n\n{CHAT_SYSTEM_RULES}"
    )
    without_sources = compose_chat_system_prompt("Rules belong to the user.")
    assert without_sources == f"Rules belong to the user.\n\n{CHAT_SYSTEM_RULES}"
    assert CHAT_SOURCE_NAMING_RULE not in without_sources
    assert compose_chat_system_prompt(has_sources=True) == (f"{CHAT_SYSTEM_RULES}\n\n{CHAT_SOURCE_NAMING_RULE}")


def test_source_naming_rule_is_added_only_when_sources_are_present(chat_accounts, chat_storage, chat_provider):
    owner, _ = chat_accounts
    owner.client.put("/api/chat/instruction", json={"instruction": "Speak in bullet points."})
    uploaded = owner.client.post(
        "/api/chat/attachments",
        files={"file": ("notes.txt", b"Entropy grows in isolated systems.", "text/plain")},
    )
    assert uploaded.status_code == 200, uploaded.text
    attachment_id = uploaded.json()["id"]

    with_source = ask(
        owner, chat_provider, message="Explain entropy", model="gpt-4o-mini", attachments=[{"id": attachment_id}]
    )
    assert with_source.status == "completed", with_source.result
    assert _system_content(chat_provider) == (
        f"Speak in bullet points.\n\n{BASE_SYSTEM_PROMPT}\n\n{CHAT_SYSTEM_RULES}\n\n{CHAT_SOURCE_NAMING_RULE}"
    )

    chat_provider.service.events.reset_mock()
    with_quote = ask(
        owner,
        chat_provider,
        message="What does this mean?",
        model="gpt-4o-mini",
        quoted_text="Selected paragraph from the note.",
    )
    assert with_quote.status == "completed", with_quote.result
    assert _system_content(chat_provider) == (
        f"Speak in bullet points.\n\n{BASE_SYSTEM_PROMPT}\n\n{CHAT_SYSTEM_RULES}\n\n{CHAT_SOURCE_NAMING_RULE}"
    )

    chat_provider.service.events.reset_mock()
    without_source = ask(owner, chat_provider, message="Hello", model="gpt-4o-mini")
    assert without_source.status == "completed", without_source.result
    content = _system_content(chat_provider)
    assert content == f"Speak in bullet points.\n\n{BASE_SYSTEM_PROMPT}\n\n{CHAT_SYSTEM_RULES}"
    assert CHAT_SOURCE_NAMING_RULE not in content


def test_conversation_instruction_overrides_user_then_clears_to_fallbacks(chat_accounts, chat_provider):
    owner, _ = chat_accounts
    owner.client.put("/api/chat/instruction", json={"instruction": "User style."})
    created = owner.client.post(
        "/api/conversations/",
        json={"custom_instruction": "Conversation style."},
    ).json()
    url = f"/api/conversations/{created['id']}"

    def send(**extra):
        chat_provider.service.events.reset_mock()
        response = ask(
            owner, chat_provider, message="Explain", model="gpt-4o-mini", conversation_id=created["id"], **extra
        )
        assert response.status == "completed", response.result
        return _system_content(chat_provider)

    assert send().startswith("Conversation style.")

    cleared = owner.client.patch(url, json={"custom_instruction": None})
    assert cleared.status_code == 200
    assert cleared.json()["custom_instruction"] is None
    assert send().startswith("User style.")

    assert owner.client.delete("/api/chat/instruction").status_code == 200
    assert send().startswith(DEFAULT_CHAT_INSTRUCTION)

    assert send(custom_instruction="Request style.").startswith("Request style.")


def test_data_api_instruction_store_round_trip(monkeypatch):
    with scratch_data_api_database(*DATA_API_MIGRATIONS) as database:
        hinted = _HintedDatabase(database)
        monkeypatch.setattr(data_api_instructions, "_database", lambda: hinted)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        clerk_user_id = str(uuid.uuid4())

        assert instruction_service.get_user_instruction(clerk_user_id) is None
        assert instruction_service.set_user_instruction(clerk_user_id, "  Custom style  ") == "Custom style"
        assert instruction_service.get_user_instruction(clerk_user_id) == "Custom style"
        assert instruction_service.effective_chat_instruction(clerk_user_id) == "Custom style"
        assert instruction_service.set_user_instruction(clerk_user_id, "Updated style") == "Updated style"
        assert instruction_service.get_user_instruction(clerk_user_id) == "Updated style"

        instruction_service.delete_user_instruction(clerk_user_id)
        assert instruction_service.get_user_instruction(clerk_user_id) is None
        instruction_service.delete_user_instruction(clerk_user_id)


def test_data_api_instruction_store_wraps_failures(monkeypatch):
    class _BrokenDatabase:
        def transaction(self):
            raise RuntimeError("unavailable")

    monkeypatch.setattr(data_api_instructions, "_database", lambda: _BrokenDatabase())

    with pytest.raises(data_api_instructions.ChatInstructionsStoreError):
        data_api_instructions.get_user_instruction("clerk_user")
    with pytest.raises(data_api_instructions.ChatInstructionsStoreError):
        data_api_instructions.set_user_instruction("clerk_user", "Style")
    with pytest.raises(data_api_instructions.ChatInstructionsStoreError):
        data_api_instructions.delete_user_instruction("clerk_user")
