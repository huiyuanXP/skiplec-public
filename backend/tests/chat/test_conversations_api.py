"""`/api/conversations`: server-side chat history, validation, ownership and the 50-per-user cap."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete as sql_delete
from sqlmodel import Session

from app.auth.service import create_access_token
from app.chat.service import MAX_CONVERSATIONS_PER_USER, conversation_service
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    MAX_CONVERSATION_NOTE_ID_LENGTH,
    ChatConversation,
    ChatMessage,
    Course,
    TaskJob,
)
from app.main import app
from app.notes import routes as notes_routes
from app.notes import search_index
from app.notes.note_helpers import NoteItem, _sanitize_note_filename
from app.persistence import artifacts as data_api_artifacts
from app.persistence import chat as data_api_chat
from app.persistence import task_jobs as data_api_tasks
from tests.conftest import create_user, delete_user
from tests.notes.data_api_scratch import scratch_database


@dataclass
class Account:
    clerk_id: str
    client: TestClient


@pytest.fixture
def accounts() -> Iterator[tuple[Account, Account]]:
    created: list[Account] = []
    names = [f"convapi_{uuid.uuid4().hex[:10]}" for _ in range(2)]
    for name in names:
        clerk_id = create_user(name)
        client = TestClient(app)
        client.cookies.set(settings.AUTH_COOKIE_NAME, create_access_token(clerk_user_id=clerk_id, username=name))
        created.append(Account(clerk_id, client))
    yield created[0], created[1]
    owners = [account.clerk_id for account in created]
    with Session(engine) as session:
        session.execute(sql_delete(TaskJob).where(TaskJob.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(ChatMessage).where(ChatMessage.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.execute(sql_delete(ChatConversation).where(ChatConversation.clerk_user_id.in_(owners)))  # type: ignore[attr-defined]
        session.commit()
    for name in names:
        delete_user(name)


def turn(prefix: str = "t", **assistant_extra) -> list[dict]:
    return [
        {"id": f"{prefix}-user", "role": "user", "content": "What is entropy?", "quoted_text": "H(X)"},
        {
            "id": f"{prefix}-assistant",
            "role": "assistant",
            "content": "A measure of uncertainty.",
            "model": "gpt-5",
            "provider": "builtin",
            "steps": [{"kind": "note", "id": "n1", "text": "Reading the note"}],
            **assistant_extra,
        },
    ]


def create(client: TestClient, **body) -> dict:
    response = client.post("/api/conversations/", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def test_a_conversation_is_created_with_its_first_turn_and_read_back_with_steps_and_model(accounts):
    owner, _ = accounts

    created = create(owner.client, title="Entropy", note_id="note-1", model="gpt-5", messages=turn())
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()

    assert fetched["note_id"] == "note-1"
    assert fetched["model"] == "gpt-5"
    assert [m["id"] for m in fetched["messages"]] == ["t-user", "t-assistant"]
    assert fetched["messages"][0]["quoted_text"] == "H(X)"
    assistant = fetched["messages"][1]
    assert (assistant["model"], assistant["provider"]) == ("gpt-5", "builtin")
    assert assistant["steps"] == [{"kind": "note", "id": "n1", "text": "Reading the note"}]


def test_browser_import_retries_read_back_the_reserved_id_under_its_owner(accounts):
    owner, other = accounts
    reserved = str(uuid.uuid4())
    url = "/api/conversations/"
    body = {"import_id": reserved, "note_id": "week", "messages": turn("import")}
    assert owner.client.post(url, json={**body, "import_id": "invalid"}).status_code == 422
    assert owner.client.post(url, json=body).json()["id"] == reserved
    assert owner.client.post(url, json=body).status_code == 409
    assert other.client.post(url, json={**body, "messages": []}).status_code == 409
    assert other.client.get(url + reserved).status_code == 404
    saved = owner.client.get(url + reserved).json()
    assert saved["note_id"] == "week"
    assert [m["id"] for m in saved["messages"]] == ["import-user", "import-assistant"]


def test_creating_without_a_body_still_makes_an_empty_conversation(accounts):
    owner, _ = accounts

    response = owner.client.post("/api/conversations/")

    assert response.status_code == 200
    assert response.json()["title"] == "New Chat"
    assert response.json()["messages"] == []


def test_timestamps_carry_a_utc_offset_so_the_browser_places_them_on_the_right_day(accounts):
    owner, _ = accounts
    created = create(owner.client, messages=turn())

    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()

    for value in (fetched["date"], fetched["updated_at"], fetched["messages"][0]["timestamp"]):
        assert datetime.fromisoformat(value).utcoffset() is not None


def test_stopped_and_failed_turns_are_stored_with_their_status(accounts):
    owner, _ = accounts
    created = create(owner.client, messages=turn(status="failed", error="Proxy error: 503", rewrite_of="Old paragraph"))
    appended = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        json={
            "messages": [
                {"id": "q2", "role": "user", "content": "again"},
                {"id": "a2", "role": "assistant", "content": "", "status": "failed", "error_kind": "insufficient_tokens"},
            ]
        },
    )

    assert appended.status_code == 200
    messages = owner.client.get(f"/api/conversations/{created['id']}").json()["messages"]
    assert (messages[1]["status"], messages[1]["error"], messages[1]["rewrite_of"]) == (
        "failed",
        "Proxy error: 503",
        "Old paragraph",
    )
    assert (messages[3]["status"], messages[3]["error_kind"]) == ("failed", "insufficient_tokens")


def test_appending_returns_the_updated_summary_and_a_retry_replaces_the_failed_turn(accounts):
    owner, _ = accounts
    created = create(owner.client, title="Chat", messages=turn(status="stopped"))

    retry = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        json={
            "messages": turn("retry"),
            "replace_from": "t-user",
            "title": "Better title",
            "model": "gpt-4",
        },
    )

    assert retry.status_code == 200
    summary = retry.json()
    assert (summary["title"], summary["model"], summary["message_count"]) == ("Better title", "gpt-4", 2)
    messages = owner.client.get(f"/api/conversations/{created['id']}").json()["messages"]
    assert [m["id"] for m in messages] == ["retry-user", "retry-assistant"]


def test_retrying_only_the_failed_reply_keeps_the_successful_branch_after_refresh_and_export(accounts):
    owner, _ = accounts
    created = create(
        owner.client,
        title="Retry branches",
        messages=[
            {"id": "q1", "role": "user", "content": "Question"},
            {"id": "a1", "role": "assistant", "content": "Successful answer", "parent_id": "q1"},
            {
                "id": "a2",
                "role": "assistant",
                "content": "",
                "parent_id": "q1",
                "status": "failed",
                "error": "Proxy error: 503",
            },
        ],
    )

    retried = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        json={
            "messages": [{"id": "a2-retry", "role": "assistant", "content": "Retried answer", "parent_id": "q1"}],
            "replace_from": "a2",
        },
    )
    assert retried.status_code == 200
    assert retried.json()["message_count"] == 3

    refreshed = owner.client.get(f"/api/conversations/{created['id']}").json()["messages"]
    assert [m["id"] for m in refreshed] == ["q1", "a1", "a2-retry"]
    assert [m["content"] for m in refreshed] == ["Question", "Successful answer", "Retried answer"]

    url = f"/api/conversations/{created['id']}/export"
    successful = owner.client.get(url, params={"leaf_id": "a1"}).json()["content"]
    assert "Successful answer" in successful
    assert "Retried answer" not in successful
    latest = owner.client.get(url, params={"leaf_id": "a2-retry"}).json()["content"]
    assert "Retried answer" in latest
    assert "Successful answer" not in latest


def test_the_list_filters_by_note_pages_and_reports_counts_models_and_times(accounts):
    owner, _ = accounts
    first = create(owner.client, title="first", note_id="note-a", model="gpt-5", messages=turn("f"))
    second = create(owner.client, title="second", note_id="note-a")
    create(owner.client, title="other", note_id="note-b")

    note_a = owner.client.get("/api/conversations/", params={"note_id": "note-a"}).json()
    page = owner.client.get("/api/conversations/", params={"note_id": "note-a", "limit": 1, "offset": 1}).json()

    assert [c["id"] for c in note_a] == [second["id"], first["id"]]
    assert [c["message_count"] for c in note_a] == [0, 2]
    assert note_a[1]["model"] == "gpt-5" and note_a[1]["note_id"] == "note-a"
    assert datetime.fromisoformat(note_a[0]["updated_at"]).utcoffset() is not None
    assert [c["id"] for c in page] == [first["id"]]


@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": MAX_CONVERSATIONS_PER_USER + 1},
        {"offset": -1},
        {"note_id": ""},
        {"note_id": "x" * (MAX_CONVERSATION_NOTE_ID_LENGTH + 1)},
    ],
)
def test_list_parameters_are_validated(accounts, params):
    owner, _ = accounts

    assert owner.client.get("/api/conversations/", params=params).status_code == 422


def test_long_chinese_title_note_ids_round_trip_through_create_list_and_get(accounts):
    owner, _ = accounts
    note_id = f"chat-0123456789ab-{_sanitize_note_filename('长' * 200)}"
    assert len(note_id) > 64

    created = create(owner.client, title="长标题", note_id=note_id, model="gpt-5", messages=turn())
    listed = owner.client.get("/api/conversations/", params={"note_id": note_id})

    assert created["note_id"] == note_id
    assert listed.status_code == 200
    assert [c["id"] for c in listed.json()] == [created["id"]]
    assert listed.json()[0]["note_id"] == note_id
    assert owner.client.get(f"/api/conversations/{created['id']}").json()["note_id"] == note_id
    assert owner.client.get("/api/conversations/", params={"note_id": f"{note_id}-other"}).json() == []


def test_the_maximum_note_id_with_multibyte_characters_round_trips(accounts):
    owner, _ = accounts
    note_id = "".join(chr(0x20000 + index) for index in range(MAX_CONVERSATION_NOTE_ID_LENGTH))

    created = create(owner.client, note_id=note_id, messages=turn())
    listed = owner.client.get("/api/conversations/", params={"note_id": note_id})

    assert len(note_id) == MAX_CONVERSATION_NOTE_ID_LENGTH
    assert created["note_id"] == note_id
    assert listed.status_code == 200
    assert [c["id"] for c in listed.json()] == [created["id"]]
    assert owner.client.get(f"/api/conversations/{created['id']}").json()["note_id"] == note_id
    assert owner.client.post("/api/conversations/", json={"note_id": f"{note_id}x"}).status_code == 422
    assert owner.client.get("/api/conversations/", params={"note_id": f"{note_id}x"}).status_code == 422


def test_other_users_get_404_for_every_operation_on_a_conversation_they_do_not_own(accounts):
    owner, intruder = accounts
    created = create(owner.client, title="private", messages=turn())
    url = f"/api/conversations/{created['id']}"

    assert intruder.client.get(url).status_code == 404
    assert intruder.client.patch(url, json={"title": "mine"}).status_code == 404
    assert intruder.client.post(f"{url}/messages", json={"messages": turn("x")}).status_code == 404
    assert intruder.client.delete(url).status_code == 404
    assert intruder.client.get("/api/conversations/").json() == []
    assert owner.client.get(url).json()["title"] == "private"
    assert len(owner.client.get(url).json()["messages"]) == 2


def test_a_message_id_used_by_another_conversation_is_a_conflict(accounts):
    owner, intruder = accounts
    create(owner.client, messages=turn("shared"))
    mine = create(intruder.client)

    response = intruder.client.post(f"/api/conversations/{mine['id']}/messages", json={"messages": turn("shared")})

    assert response.status_code == 409
    assert intruder.client.get(f"/api/conversations/{mine['id']}").json()["messages"] == []
    assert intruder.client.post("/api/conversations/", json={"messages": turn("shared")}).status_code == 409
    assert len(intruder.client.get("/api/conversations/").json()) == 1


def test_appending_the_same_turn_twice_stores_it_once(accounts):
    owner, _ = accounts
    created = create(owner.client)
    url = f"/api/conversations/{created['id']}/messages"

    owner.client.post(url, json={"messages": turn()})
    second = owner.client.post(url, json={"messages": turn()})

    assert second.status_code == 200 and second.json()["message_count"] == 2


def test_import_activity_is_scoped_to_browser_batches_and_normalized_to_utc(accounts):
    owner, _ = accounts
    url = "/api/conversations/"
    first = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(days=5)
    latest = first + timedelta(days=2)
    batch = {
        "import_id": str(uuid.uuid4()),
        "messages": [{"id": "first", "role": "user", "content": "old", "created_at": first.isoformat()}],
        "import_last_message_at": latest.astimezone(timezone(timedelta(hours=8))).isoformat(),
    }
    for invalid in ({"import_id": None}, {"rebuild": True}, {"messages": []}):
        assert owner.client.post(url, json={**batch, **invalid}).status_code == 422
    created = create(owner.client, **batch)
    assert datetime.fromisoformat(created["updated_at"]) == latest
    assert datetime.fromisoformat(created["date"]) == first
    assert datetime.fromisoformat(created["messages"][0]["timestamp"]) == first


def test_rebuilding_old_history_stays_saved_when_the_user_is_at_the_cap(accounts, monkeypatch):
    owner, _ = accounts
    cap = 3
    monkeypatch.setattr("app.chat.service.MAX_CONVERSATIONS_PER_USER", cap)
    for index in range(cap):
        create(owner.client, title=f"recent {index}")

    old_start = datetime.now(timezone.utc) - timedelta(days=3)
    old_messages = [
        {
            "id": f"restored-{index}",
            "role": "user" if index % 2 == 0 else "assistant",
            "content": f"old {index}",
            "parent_id": None if index == 0 else f"restored-{index - 1}",
            "created_at": (old_start + timedelta(seconds=index)).isoformat(),
        }
        for index in range(150)
    ]
    created = create(owner.client, title="Rebuilt", messages=old_messages[:100], rebuild=True)

    fetched = owner.client.get(f"/api/conversations/{created['id']}")
    assert fetched.status_code == 200
    rebuilt_updated = datetime.fromisoformat(created["updated_at"])
    rebuilt_date = datetime.fromisoformat(created["date"])
    assert abs((datetime.now(timezone.utc) - rebuilt_updated).total_seconds()) < 60
    assert abs((old_start - rebuilt_date).total_seconds()) < 1
    assert datetime.fromisoformat(fetched.json()["messages"][0]["timestamp"]) == old_start

    appended = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        json={
            "messages": [
                *old_messages[100:],
                {"id": "restored-latest-user", "role": "user", "content": "latest", "parent_id": "restored-149"},
                {
                    "id": "restored-latest-assistant",
                    "role": "assistant",
                    "content": "latest answer",
                    "parent_id": "restored-latest-user",
                },
            ]
        },
    )
    assert appended.status_code == 200, appended.text
    assert appended.json()["message_count"] == 152
    listed = [item["id"] for item in owner.client.get("/api/conversations/").json()]
    assert len(listed) == cap
    assert created["id"] in listed


def test_the_fifty_first_conversation_evicts_the_least_recently_updated(accounts):
    owner, _ = accounts
    ids = [create(owner.client, title=f"chat {index}", note_id="note-a")["id"] for index in range(MAX_CONVERSATIONS_PER_USER)]
    # A new turn makes the first conversation the most recently updated one.
    owner.client.post(f"/api/conversations/{ids[0]}/messages", json={"messages": turn()})

    newest = create(owner.client, title="chat 50", note_id="note-a")

    listed = [c["id"] for c in owner.client.get("/api/conversations/", params={"limit": MAX_CONVERSATIONS_PER_USER}).json()]
    assert len(listed) == MAX_CONVERSATIONS_PER_USER
    assert listed[:2] == [newest["id"], ids[0]]
    assert ids[1] not in listed
    assert owner.client.get(f"/api/conversations/{ids[1]}").status_code == 404


def test_deleting_a_conversation_moves_it_to_the_trash_and_restores_it(accounts):
    owner, intruder = accounts
    created = create(owner.client, title="Entropy notes", note_id="note-1", messages=turn())

    deleted = owner.client.delete(f"/api/conversations/{created['id']}")

    assert deleted.status_code == 200
    assert deleted.json() == {
        "success": True,
        "message": "Conversation moved to Trash",
        "restorable": True,
        "conversation_id": created["id"],
    }
    assert owner.client.get(f"/api/conversations/{created['id']}").status_code == 404
    assert owner.client.get("/api/conversations/").json() == []
    assert owner.client.patch(f"/api/conversations/{created['id']}", json={"title": "x"}).status_code == 404
    assert (
        owner.client.post(f"/api/conversations/{created['id']}/messages", json={"messages": turn("later")}).status_code
        == 404
    )
    assert intruder.client.delete(f"/api/conversations/{created['id']}").status_code == 404
    entries = owner.client.get("/api/html_notes/trash/").json()
    assert [(entry["kind"], entry["id"], entry["name"], entry["days_left"]) for entry in entries] == [
        ("conversation", created["id"], "Entropy notes", 7)
    ]

    restored = owner.client.post(f"/api/html_notes/trash/conversation/{created['id']}/restore")

    assert restored.status_code == 200
    assert [message["id"] for message in owner.client.get(f"/api/conversations/{created['id']}").json()["messages"]] == [
        "t-user",
        "t-assistant",
    ]
    assert owner.client.get("/api/html_notes/trash/").json() == []


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"title": ""},
        {"title": "   "},
        {"title": None},
        {"title": "x" * 257},
        {"model": ""},
        {"custom_instruction": "x" * 4001},
        {"resource_scope": {"note_ids": [], "course_ids": []}},
        {"resource_scope": {"note_ids": ["../secret"], "course_ids": []}},
    ],
)
def test_patch_rejects_empty_or_oversized_values(accounts, body):
    owner, _ = accounts
    created = create(owner.client, title="Original")

    response = owner.client.patch(f"/api/conversations/{created['id']}", json=body)

    assert response.status_code == 422
    assert owner.client.get(f"/api/conversations/{created['id']}").json()["title"] == "Original"


def test_patch_saves_the_selected_model_and_title(accounts):
    owner, _ = accounts
    created = create(owner.client, title="Original")
    url = f"/api/conversations/{created['id']}"

    renamed = owner.client.patch(url, json={"title": "Renamed"})
    switched = owner.client.patch(url, json={"model": "gpt-5"})

    assert renamed.json()["title"] == "Renamed"
    assert switched.json()["model"] == "gpt-5"
    fetched = owner.client.get(url).json()
    assert (fetched["title"], fetched["model"]) == ("Renamed", "gpt-5")


def test_patch_saves_the_model_source_and_thinking_with_the_model(accounts):
    owner, _ = accounts
    created = create(owner.client, title="Original", model="gpt-4o-mini")
    url = f"/api/conversations/{created['id']}"

    switched = owner.client.patch(url, json={"model": "gpt-5", "provider": "openrouter", "thinking": "high"})

    assert switched.status_code == 200
    assert (switched.json()["provider"], switched.json()["thinking"]) == ("openrouter", "high")
    fetched = owner.client.get(url).json()
    assert (fetched["model"], fetched["provider"], fetched["thinking"]) == ("gpt-5", "openrouter", "high")
    listed = owner.client.get("/api/conversations/").json()[0]
    assert (listed["model"], listed["provider"], listed["thinking"]) == ("gpt-5", "openrouter", "high")

    cleared = owner.client.patch(url, json={"model": "gpt-4o-mini"})
    assert cleared.status_code == 200
    assert (cleared.json()["provider"], cleared.json()["thinking"]) == (None, None)


def test_patch_rejects_an_unsupported_thinking_effort(accounts):
    owner, _ = accounts
    created = create(owner.client, model="gpt-5", provider="openrouter", thinking="high")
    url = f"/api/conversations/{created['id']}"

    rejected = owner.client.patch(url, json={"model": "gpt-5", "provider": "openrouter", "thinking": "max"})

    assert rejected.status_code == 422
    assert "minimal, low, medium, high" in rejected.json()["detail"]
    fetched = owner.client.get(url).json()
    assert (fetched["model"], fetched["provider"], fetched["thinking"]) == ("gpt-5", "openrouter", "high")


def test_scope_and_instruction_round_trip_and_explicit_null_clears(chat_accounts, monkeypatch):
    owner, _ = chat_accounts
    notes = [
        NoteItem(task_id=note_id, file_name="note.md", mtime=0, size=1, note_type="markdown")
        for note_id in ("note-1", "note-2", "note-3")
    ]
    monkeypatch.setattr(notes_routes, "list_user_notes", lambda current_user: notes)
    with Session(engine) as session:
        session.add(Course(id="course-1", clerk_user_id=owner.clerk_id, name="Course"))
        session.commit()
    scope = {"note_ids": ["note-1", "note-2"], "course_ids": ["course-1"]}
    created = create(owner.client, resource_scope=scope, custom_instruction="  Be concise.  ")
    url = f"/api/conversations/{created['id']}"

    assert created["resource_scope"] == scope
    assert created["custom_instruction"] == "Be concise."
    listed = owner.client.get("/api/conversations/").json()
    assert listed[0]["resource_scope"] == scope
    assert listed[0]["custom_instruction"] == "Be concise."

    instruction_only = owner.client.patch(url, json={"custom_instruction": "New style."})
    assert instruction_only.status_code == 200
    assert instruction_only.json()["resource_scope"] == scope
    assert instruction_only.json()["custom_instruction"] == "New style."

    scope_only = owner.client.patch(url, json={"resource_scope": {"note_ids": ["note-3"], "course_ids": []}})
    assert scope_only.status_code == 200
    assert scope_only.json()["resource_scope"] == {"note_ids": ["note-3"], "course_ids": []}
    assert scope_only.json()["custom_instruction"] == "New style."

    cleared = owner.client.patch(url, json={"resource_scope": None, "custom_instruction": None})
    assert cleared.status_code == 200
    assert cleared.json()["resource_scope"] is None
    assert cleared.json()["custom_instruction"] is None
    fetched = owner.client.get(url).json()
    assert fetched["resource_scope"] is None
    assert fetched["custom_instruction"] is None


def test_messages_round_trip_attachments_and_sources(accounts):
    owner, _ = accounts
    attachment = {
        "id": "attach-1",
        "name": "diagram.png",
        "mime_type": "image/png",
        "kind": "image",
        "size": 120,
    }
    source = {
        "kind": "note",
        "id": "note-1",
        "label": "Thermodynamics",
        "task_id": "note-1",
        "chunks": 2,
        "truncated": False,
    }
    created = create(
        owner.client,
        messages=[
            {"id": "attach-user", "role": "user", "content": "Question", "attachments": [attachment]},
            {
                "id": "attach-assistant",
                "role": "assistant",
                "content": "Answer",
                "sources": [source],
                "truncated": True,
                "output_truncated": True,
            },
        ],
    )

    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert fetched["messages"][0]["attachments"] == [attachment]
    stored_source = fetched["messages"][1]["sources"][0]
    assert (stored_source["kind"], stored_source["id"], stored_source["label"], stored_source["chunks"]) == (
        "note",
        "note-1",
        "Thermodynamics",
        2,
    )
    assert fetched["messages"][1]["truncated"] is True
    assert fetched["messages"][1]["output_truncated"] is True
    with Session(engine) as session:
        user_row = session.get(ChatMessage, "attach-user")
        assistant_row = session.get(ChatMessage, "attach-assistant")
        assert user_row.extra_metadata["attachments"] == [attachment]
        assert assistant_row.extra_metadata["sources"][0]["id"] == "note-1"
        assert assistant_row.extra_metadata["truncated"] is True
        assert assistant_row.extra_metadata["output_truncated"] is True


@pytest.mark.parametrize(
    "message",
    [
        {"id": "bad id!", "role": "user", "content": "x"},
        {"id": "", "role": "user", "content": "x"},
        {"id": "x" * 65, "role": "user", "content": "x"},
        {"id": "m", "role": "system", "content": "x"},
        {"id": "m", "role": "user", "content": "x" * 200_001},
        {"id": "m", "role": "assistant", "content": "x", "status": "weird"},
        {"id": "m", "role": "assistant", "content": "x", "steps": [{"blob": "x" * 140_000}]},
        {"id": "m", "role": "user"},
    ],
)
def test_invalid_messages_are_rejected_without_changing_the_conversation(accounts, message):
    owner, _ = accounts
    created = create(owner.client)

    response = owner.client.post(f"/api/conversations/{created['id']}/messages", json={"messages": [message]})

    assert response.status_code == 422
    assert owner.client.get(f"/api/conversations/{created['id']}").json()["messages"] == []


def test_append_requires_at_least_one_message_and_a_bounded_batch(accounts):
    owner, _ = accounts
    created = create(owner.client)
    url = f"/api/conversations/{created['id']}/messages"
    batch = [{"id": f"m{index}", "role": "user", "content": "x"} for index in range(101)]

    assert owner.client.post(url, json={"messages": []}).status_code == 422
    assert owner.client.post(url, json={"messages": batch}).status_code == 422
    assert owner.client.post("/api/conversations/", json={"messages": batch}).status_code == 422
    assert (
        owner.client.post(
            "/api/conversations/", json={"note_id": "n" * (MAX_CONVERSATION_NOTE_ID_LENGTH + 1)}
        ).status_code
        == 422
    )
    assert owner.client.post("/api/conversations/", json={"title": ""}).status_code == 422


def test_appending_to_a_missing_conversation_is_404(accounts):
    owner, _ = accounts

    response = owner.client.post("/api/conversations/missing/messages", json={"messages": turn()})

    assert response.status_code == 404


def test_deleting_removes_the_conversation_and_its_messages(accounts):
    owner, _ = accounts
    created = create(owner.client, messages=turn())

    assert owner.client.delete(f"/api/conversations/{created['id']}").status_code == 200

    assert owner.client.get(f"/api/conversations/{created['id']}").status_code == 404
    assert conversation_service.get_messages(created["id"], owner.clerk_id) == []


def test_unauthenticated_requests_are_rejected(client):
    assert client.post("/api/conversations/x/messages", json={"messages": turn()}).status_code == 401
    assert client.patch("/api/conversations/x", json={"title": "t"}).status_code == 401


def test_branches_round_trip_parents_and_usage_and_reject_foreign_parents(accounts):
    owner, intruder = accounts
    usage = {"prompt_tokens": 30, "completion_tokens": 7, "cost": 0.2}
    created = create(
        owner.client,
        messages=[
            {"id": "q1", "role": "user", "content": "Explain entropy"},
            {"id": "a1", "role": "assistant", "content": "First answer", "parent_id": "q1", "usage": usage},
        ],
    )
    url = f"/api/conversations/{created['id']}/messages"

    regenerated = owner.client.post(
        url,
        json={
            "messages": [
                {
                    "id": "a2",
                    "role": "assistant",
                    "content": "Second answer",
                    "parent_id": "q1",
                    "model": "gpt-4",
                    "usage": {"prompt_tokens": 11, "completion_tokens": 5},
                }
            ],
            "model": "gpt-4",
        },
    )

    assert regenerated.status_code == 200
    assert regenerated.json()["model"] == "gpt-4"
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert [(m["id"], m["parent_id"]) for m in fetched["messages"]] == [
        ("q1", None),
        ("a1", "q1"),
        ("a2", "q1"),
    ]
    assert fetched["messages"][1]["usage"] == usage
    assert fetched["messages"][2]["usage"] == {"prompt_tokens": 11, "completion_tokens": 5, "cost": None}

    for bad_parent in ("missing", "q1"):
        response = intruder.client.post(url, json={"messages": [{"id": "x", "role": "assistant", "content": "x", "parent_id": bad_parent}]})
        assert response.status_code == 404
    assert owner.client.post(url, json={"messages": [{"id": "x", "role": "assistant", "content": "x", "parent_id": "missing"}]}).status_code == 422
    assert owner.client.post("/api/conversations/", json={"messages": [{"id": "y", "role": "user", "content": "x", "parent_id": "self"}]}).status_code == 422
    assert owner.client.post(
        url, json={"messages": [{"id": "bad", "role": "assistant", "content": "x", "usage": {"prompt_tokens": -1, "completion_tokens": 0}}]}
    ).status_code == 422


def test_message_usage_sanitizes_non_finite_token_numbers(accounts):
    owner, _ = accounts
    created = create(
        owner.client,
        messages=[{"id": "q1", "role": "user", "content": "first"}],
    )
    response = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        content=(
            '{"messages": [{"id": "a1", "role": "assistant", "content": "answer", "parent_id": "q1", '
            '"usage": {"prompt_tokens": NaN, "completion_tokens": Infinity, "cost": NaN}}]}'
        ),
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 200
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert fetched["messages"][-1]["usage"] == {
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "cost": None,
    }


def test_edit_resend_keeps_the_old_branch_and_parents_the_new_question_and_answer(accounts):
    owner, _ = accounts
    created = create(
        owner.client,
        messages=[
            {"id": "q1", "role": "user", "content": "first"},
            {"id": "a1", "role": "assistant", "content": "answer one", "parent_id": "q1"},
            {"id": "q2", "role": "user", "content": "second", "parent_id": "a1"},
            {"id": "a2", "role": "assistant", "content": "answer two", "parent_id": "q2"},
        ],
    )

    response = owner.client.post(
        f"/api/conversations/{created['id']}/messages",
        json={
            "messages": [
                {"id": "q2-edited", "role": "user", "content": "second edited", "parent_id": "a1"},
                {"id": "a2-edited", "role": "assistant", "content": "new answer", "parent_id": "q2-edited"},
            ]
        },
    )

    assert response.status_code == 200
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert [(m["id"], m["parent_id"]) for m in fetched["messages"]] == [
        ("q1", None),
        ("a1", "q1"),
        ("q2", "a1"),
        ("a2", "q2"),
        ("q2-edited", "a1"),
        ("a2-edited", "q2-edited"),
    ]
    assert [m["content"] for m in fetched["messages"]][-2:] == ["second edited", "new answer"]


def test_feedback_is_saved_changed_and_cleared_without_leaving_the_owner(accounts):
    owner, intruder = accounts
    created = create(
        owner.client,
        messages=[
            {"id": "q1", "role": "user", "content": "Explain entropy"},
            {"id": "a1", "role": "assistant", "content": "A measure of uncertainty."},
        ],
    )
    feedback_url = f"/api/conversations/{created['id']}/messages/a1/feedback"

    liked = owner.client.put(feedback_url, json={"rating": "up"})
    assert liked.status_code == 200
    assert liked.json() == {"message_id": "a1", "rating": "up", "reason": None}

    updated = owner.client.put(feedback_url, json={"rating": "down", "reason": "  missed the proof  "})
    assert updated.status_code == 200
    assert updated.json()["reason"] == "missed the proof"
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert (fetched["messages"][1]["feedback_rating"], fetched["messages"][1]["feedback_reason"]) == (
        "down",
        "missed the proof",
    )

    for client in (intruder.client,):
        assert client.put(feedback_url, json={"rating": "up"}).status_code == 404
        assert client.delete(feedback_url).status_code == 404
        assert client.get(f"/api/conversations/{created['id']}").status_code == 404
    assert owner.client.get(f"/api/conversations/{created['id']}").json()["messages"][1]["feedback_rating"] == "down"

    cleared = owner.client.delete(feedback_url)
    assert cleared.status_code == 200
    assert cleared.json() == {"message_id": "a1", "rating": None, "reason": None}
    fetched = owner.client.get(f"/api/conversations/{created['id']}").json()
    assert (fetched["messages"][1]["feedback_rating"], fetched["messages"][1]["feedback_reason"]) == (None, None)

    assert owner.client.put(feedback_url, json={"rating": None, "reason": "ignored"}).status_code == 200
    assert owner.client.put(feedback_url, json={"rating": "sideways"}).status_code == 422
    assert owner.client.put(feedback_url, json={"rating": "up", "reason": "two\nlines"}).status_code == 422
    assert owner.client.put(feedback_url, json={"rating": "up", "reason": "x" * 501}).status_code == 422
    assert owner.client.put(
        f"/api/conversations/{created['id']}/messages/q1/feedback", json={"rating": "up"}
    ).status_code == 422
    assert owner.client.put(
        f"/api/conversations/{created['id']}/messages/missing/feedback", json={"rating": "up"}
    ).status_code == 404


def test_export_renders_only_the_current_branch_and_saves_it_as_a_note(accounts):
    owner, intruder = accounts
    created = create(
        owner.client,
        title="Entropy notes",
        messages=[
            {"id": "q1", "role": "user", "content": "Explain entropy", "quoted_text": "H(X)"},
            {"id": "a1", "role": "assistant", "content": "first draft", "parent_id": "q1"},
            {"id": "a2", "role": "assistant", "content": "polished answer", "parent_id": "q1"},
            {"id": "q2", "role": "user", "content": "follow up", "parent_id": "a2"},
            {"id": "a3", "role": "assistant", "content": "follow up answer", "parent_id": "q2"},
            {"id": "q2-alt", "role": "user", "content": "other follow up", "parent_id": "a2"},
            {"id": "a3-alt", "role": "assistant", "content": "other answer", "parent_id": "q2-alt"},
        ],
    )
    url = f"/api/conversations/{created['id']}/export"

    exported = owner.client.get(url, params={"leaf_id": "a3"})
    assert exported.status_code == 200
    payload = exported.json()
    assert payload["file_name"] == "Entropy notes.md"
    markdown = payload["content"]
    assert markdown.startswith("# Entropy notes\n")
    for included in ("Explain entropy", "> H(X)", "polished answer", "follow up", "follow up answer"):
        assert included in markdown
    for excluded in ("first draft", "other follow up", "other answer"):
        assert excluded not in markdown

    older_branch = owner.client.get(url, params={"leaf_id": "a1"}).json()["content"]
    assert "first draft" in older_branch and "polished answer" not in older_branch
    assert owner.client.get(url, params={"leaf_id": "missing"}).status_code == 422
    empty = create(owner.client, title="Empty")
    assert owner.client.get(f"/api/conversations/{empty['id']}/export").status_code == 422
    assert intruder.client.get(url, params={"leaf_id": "a3"}).status_code == 404
    assert intruder.client.post(f"{url}/note", json={"leaf_id": "a3"}).status_code == 404

    saved = owner.client.post(f"/api/conversations/{created['id']}/export/note", json={"leaf_id": "a3"})
    assert saved.status_code == 201
    note = saved.json()
    assert note["title"] == "Entropy notes"
    assert note["file_name"] == "Entropy notes.md"
    with Session(engine) as session:
        task = session.get(TaskJob, note["task_id"])
        assert task is not None
        assert (task.clerk_user_id, task.type, task.status, task.display_name) == (
            owner.clerk_id,
            "note",
            "completed",
            "Entropy notes",
        )
        assert task.result == {"exported_from_conversation": created["id"]}
    stored = owner.client.get(f"/api/html_notes/task/{note['task_id']}/content")
    assert stored.status_code == 200
    assert stored.json()["content"] == markdown
    assert stored.json()["version"] == 1


def test_saving_a_branch_as_a_note_registers_the_task_through_the_data_api_route(accounts, monkeypatch):
    owner, intruder = accounts
    name = f"test_chat_note_{uuid.uuid4().hex[:8]}"
    with scratch_database(
        name,
        "chat_messages, chat_conversations, task_jobs, note_search_documents, artifacts, artifact_heads, op_records, workspace_migrations",
    ) as database:
        def scratch():
            return database

        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(data_api_artifacts, "_database", scratch)
        monkeypatch.setattr(data_api_chat, "_database", scratch)
        monkeypatch.setattr(data_api_tasks, "_database", scratch)
        monkeypatch.setattr(search_index, "_database", scratch)

        created = create(
            owner.client,
            title="Entropy notes",
            messages=[
                {"id": "q1", "role": "user", "content": "Explain entropy", "quoted_text": "H(X)"},
                {"id": "a1", "role": "assistant", "content": "first draft", "parent_id": "q1"},
                {"id": "a2", "role": "assistant", "content": "polished answer", "parent_id": "q1"},
            ],
        )
        assert created["id"]

        response = owner.client.post(
            f"/api/conversations/{created['id']}/export/note", json={"leaf_id": "a2"}
        )

        assert response.status_code == 201, response.text
        note = response.json()
        assert (note["title"], note["file_name"]) == ("Entropy notes", "Entropy notes.md")
        task = data_api_tasks.get_task(note["task_id"])
        assert task is not None
        assert (task["clerk_user_id"], task["type"], task["status"], task["short_id"]) == (
            owner.clerk_id,
            "note",
            "completed",
            note["task_id"],
        )
        assert task["display_name"] == "Entropy notes"
        assert task["result"] == {"exported_from_conversation": created["id"]}
        stored = owner.client.get(f"/api/html_notes/task/{note['task_id']}/content")
        assert stored.status_code == 200, stored.text
        assert stored.json()["version"] == 1
        assert "polished answer" in stored.json()["content"]
        assert "first draft" not in stored.json()["content"]
        assert intruder.client.post(
            f"/api/conversations/{created['id']}/export/note", json={"leaf_id": "a2"}
        ).status_code == 404


def test_get_conversation_returns_every_message_past_the_history_window(accounts):
    owner, _ = accounts
    first = [
        {
            "id": f"m{index}",
            "role": "user" if index % 2 == 0 else "assistant",
            "content": f"first {index}",
            **({"parent_id": f"m{index - 1}"} if index else {}),
        }
        for index in range(100)
    ]
    created = create(owner.client, title="Long conversation", messages=first)
    later = [
        {
            "id": f"m{index}",
            "role": "user" if index % 2 == 0 else "assistant",
            "content": f"later {index}",
            "parent_id": f"m{index - 1}",
        }
        for index in range(100, 150)
    ]
    appended = owner.client.post(f"/api/conversations/{created['id']}/messages", json={"messages": later})
    assert appended.status_code == 200, appended.text

    fetched = owner.client.get(f"/api/conversations/{created['id']}")
    assert fetched.status_code == 200
    messages = fetched.json()["messages"]
    assert len(messages) == 150
    assert [message["id"] for message in messages] == [f"m{index}" for index in range(150)]

    exported = owner.client.get(
        f"/api/conversations/{created['id']}/export", params={"leaf_id": "m149"}
    )
    assert exported.status_code == 200
    content = exported.json()["content"]
    assert "first 0" in content and "later 149" in content


def test_replacing_an_explicit_root_keeps_another_root_branch(accounts):
    owner, _ = accounts
    created = create(
        owner.client,
        title="Roots",
        messages=[
            {"id": "q1", "role": "user", "content": "first root", "parent_id": None},
            {"id": "q1-edit", "role": "user", "content": "second root", "parent_id": None},
        ],
    )
    url = f"/api/conversations/{created['id']}"

    saved = owner.client.post(
        f"{url}/messages",
        json={
            "messages": [
                {"id": "q1-retry", "role": "user", "content": "replacement root", "parent_id": None},
            ],
            "replace_from": "q1",
        },
    )
    assert saved.status_code == 200, saved.text

    fetched = owner.client.get(url).json()["messages"]
    assert [(m["id"], m["parent_id"]) for m in fetched] == [("q1-edit", None), ("q1-retry", None)]
    exported = owner.client.get(f"{url}/export", params={"leaf_id": "q1-edit"}).json()["content"]
    assert "second root" in exported and "replacement root" not in exported


def test_editing_the_first_question_saves_two_root_branches_and_exports_each_alone(accounts):
    owner, _ = accounts
    created = create(
        owner.client,
        title="First question",
        messages=[
            {"id": "q1", "role": "user", "content": "original question", "parent_id": None},
            {"id": "a1", "role": "assistant", "content": "original answer", "parent_id": "q1"},
        ],
    )
    url = f"/api/conversations/{created['id']}"
    saved = owner.client.post(
        f"{url}/messages",
        json={
            "messages": [
                {"id": "q1-edited", "role": "user", "content": "edited question", "parent_id": None},
                {"id": "a1-edited", "role": "assistant", "content": "edited answer", "parent_id": "q1-edited"},
            ]
        },
    )
    assert saved.status_code == 200, saved.text

    fetched = owner.client.get(url).json()["messages"]
    assert [(m["id"], m["parent_id"]) for m in fetched] == [
        ("q1", None),
        ("a1", "q1"),
        ("q1-edited", None),
        ("a1-edited", "q1-edited"),
    ]
    original = owner.client.get(f"{url}/export", params={"leaf_id": "a1"}).json()["content"]
    edited = owner.client.get(f"{url}/export", params={"leaf_id": "a1-edited"}).json()["content"]
    assert "original question" in original and "original answer" in original
    assert "edited question" not in original and "edited answer" not in original
    assert "edited question" in edited and "edited answer" in edited
    assert "original question" not in edited and "original answer" not in edited

    legacy = owner.client.post(
        f"{url}/messages",
        json={
            "messages": [
                {"id": "oq", "role": "user", "content": "old client question"},
                {"id": "oa", "role": "assistant", "content": "old client answer"},
            ]
        },
    )
    assert legacy.status_code == 200, legacy.text
    fetched = owner.client.get(url).json()["messages"]
    assert [(m["id"], m["parent_id"]) for m in fetched[-2:]] == [("oq", "a1-edited"), ("oa", "oq")]
