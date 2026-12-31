"""Conversation storage on both persistence backends: server-side history, the per-user cap and ownership.

The SQLAlchemy backend uses the test database through the ORM. The Data API backend runs its real SQL, parameter
style included, against a scratch PostgreSQL schema with the Chat and account migrations.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import text

from app.auth.dependencies import CurrentUser
from app.chat import service as chat_service
from app.chat.service import (
    ConversationIdConflictError,
    ConversationService,
    MessageFeedbackTargetError,
    MessageIdConflictError,
    MessageParentError,
    NewMessage,
)
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import MAX_CONVERSATION_NOTE_ID_LENGTH
from app.notes import trash
from app.notes.trash_store import get_trash_store
from app.persistence import chat as data_api_chat
from app.persistence import task_jobs as data_api_tasks
from app.persistence.chat import ConversationSearch, title_pattern
from app.persistence.data_api import _UUID_STRING, DataApiResponseTooLargeError
from tests.conftest import create_user, delete_user
from tests.learning.conftest import scratch_data_api_database

SQL_DIRECTORY = Path(__file__).parents[2] / "app" / "persistence" / "sql"
MIGRATIONS = [
    SQL_DIRECTORY / "0001_staging.sql",
    SQL_DIRECTORY / "0004_note_folders.sql",
    SQL_DIRECTORY / "0005_task_jobs.sql",
    SQL_DIRECTORY / "0007_chat_conversations.sql",
    SQL_DIRECTORY / "0008_llm_provider_configs.sql",
    SQL_DIRECTORY / "0013_courses.sql",
    SQL_DIRECTORY / "0017_chat_conversation_model.sql",
    SQL_DIRECTORY / "0018_provider_enabled_order.sql",
    SQL_DIRECTORY / "0020_trash.sql",
    SQL_DIRECTORY / "0023_chat_conversation_trash.sql",
    SQL_DIRECTORY / "0025_artifact_trash.sql",
    SQL_DIRECTORY / "0028_chat_message_branches.sql",
    SQL_DIRECTORY / "0029_chat_message_feedback.sql",
    SQL_DIRECTORY / "0030_platform_provider_config.sql",
    SQL_DIRECTORY / "0031_llm_provider_model_ids_nullable.sql",
    SQL_DIRECTORY / "0036_chat_scope_instructions.sql",
    SQL_DIRECTORY / "0042_chat_note_identity.sql",
    SQL_DIRECTORY / "0043_chat_note_conflicts.sql",
    SQL_DIRECTORY / "0044_namespace_paper_chat.sql",
    SQL_DIRECTORY / "0045_chat_alias_owner.sql",
    SQL_DIRECTORY / "0057_user_managed_endpoints.sql",
    SQL_DIRECTORY / "0067_conversation_model_source.sql",
]


class _HintedTransaction:
    """Like the RDS Data API, bind UUID-looking strings as `uuid` values: TEXT columns then need an explicit CAST."""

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


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def message(message_id: str | None = None, role: str = "user", content: str = "hello", **extra) -> NewMessage:
    return NewMessage(id=message_id or uuid.uuid4().hex, role=role, content=content, created_at=_now(), **extra)


@pytest.fixture
def users() -> Iterator[tuple[str, str]]:
    names = [f"chatstore_{uuid.uuid4().hex[:10]}" for _ in range(2)]
    ids = tuple(create_user(name) for name in names)
    yield ids  # type: ignore[misc]
    cleaner = ConversationService()
    store = get_trash_store()
    for clerk_id in ids:
        user = CurrentUser(clerk_user_id=clerk_id, username=clerk_id, role="user")
        for summary in cleaner.list_conversations(clerk_id, limit=100):
            trash.trash_container(clerk_id, "conversation", summary.conversation.id)
        for conversation_id in store.trashed_ids(clerk_id, "conversation"):
            trash.purge_item(user, "conversation", conversation_id)
    for name in names:
        delete_user(name)


@pytest.fixture(params=["sqlalchemy", "data_api"])
def conversations(request: pytest.FixtureRequest, users, monkeypatch: pytest.MonkeyPatch) -> Iterator[ConversationService]:
    if request.param == "sqlalchemy":
        yield ConversationService()
        return
    with scratch_data_api_database(*MIGRATIONS) as database:
        with database._engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE note_search_documents ("
                    "username TEXT NOT NULL, task_id TEXT NOT NULL, "
                    "deleted BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY (username, task_id))"
                )
            )
        hinted = _HintedDatabase(database)
        monkeypatch.setattr(data_api_chat, "_database", lambda: hinted)
        monkeypatch.setattr(data_api_tasks, "_database", lambda: hinted)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        yield ConversationService()


# Behavior whose SQL is not a storage contract of its own runs on the hand-written Data API backend only.
one_backend = pytest.mark.parametrize("conversations", ["data_api"], indirect=True)


def test_data_api_list_storage_owners_reads_users_table(monkeypatch: pytest.MonkeyPatch):
    with scratch_data_api_database() as database:
        with database._engine.begin() as connection:
            connection.execute(
                text(
                    "CREATE TABLE users ("
                    "clerk_subject TEXT NOT NULL, storage_owner_key TEXT NOT NULL)"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO users (clerk_subject, storage_owner_key) VALUES "
                    "('user_one', 'owner_one'), ('user_two', 'owner_two'), ('', '')"
                )
            )
        monkeypatch.setattr(data_api_chat, "_database", lambda: database)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")

        owners = ConversationService().list_storage_owners()

    assert owners == [("user_one", "owner_one"), ("user_two", "owner_two")]


@pytest.mark.parametrize("backend", ["sqlalchemy", "data_api"])
def test_reference_lookup_batches_candidates_per_backend(
    backend: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    pairs = [(f"owner-{index}", f"attachment-{index}") for index in range(205)]
    batches: list[list[tuple[str, str]]] = []

    def record(batch: Sequence[tuple[str, str]], *, exclude_trashed: bool) -> set[tuple[str, str]]:
        assert exclude_trashed is False
        batches.append(list(batch))
        return set()

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", backend)
    if backend == "data_api":
        monkeypatch.setattr(data_api_chat, "referenced_attachment_pairs", record)
    else:
        monkeypatch.setattr(
            ConversationService,
            "_referenced_attachment_pairs_sqlalchemy",
            staticmethod(record),
        )

    result = ConversationService().referenced_attachment_ids(pairs)

    assert [len(batch) for batch in batches] == [200, 5]
    assert result == set()


def test_pending_uuid_task_id_remains_a_text_key_with_data_api_type_hints(monkeypatch):
    from app.notes import chat_identity, search_index

    task_id = str(uuid.uuid4())
    with scratch_data_api_database(*MIGRATIONS) as database:
        hinted = _HintedDatabase(database)
        monkeypatch.setattr(data_api_chat, "_database", lambda: hinted)
        monkeypatch.setattr(search_index, "_database", lambda: hinted)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(chat_identity, "paper_document_ids", lambda _: set())
        service = ConversationService()
        chat = service.create_conversation("owner", note_id=task_id)
        with hinted.transaction() as tx:
            tx.execute(
                "UPDATE chat_conversations SET legacy_note_state='pending' WHERE id=CAST(:id AS text)",
                {"id": chat.id},
            )
        chat_identity.migrate_chat_note_ids("username", "owner")
        assert service.get_conversation(chat.id, "owner").note_id == task_id


def test_oversized_data_api_responses_are_paged_without_truncating_history(users, monkeypatch: pytest.MonkeyPatch):
    owner, _ = users
    with scratch_data_api_database(*MIGRATIONS) as database:
        hinted = _HintedDatabase(database)
        monkeypatch.setattr(data_api_chat, "_database", lambda: hinted)
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
        messages = [
            NewMessage(
                id=f"page-{index}",
                role="user" if index % 2 == 0 else "assistant",
                content=str(index),
                created_at=_now() + timedelta(microseconds=index),
                parent_id=f"page-{index - 1}" if index else None,
                parent_specified=True,
            )
            for index in range(10)
        ]
        created = ConversationService().create_conversation(owner, messages=messages)

        class _OversizedTransaction(_HintedTransaction):
            def query(self, sql, parameters=None):
                if "LIMIT :limit" in sql and int((parameters or {}).get("limit", 0)) > 2:
                    raise DataApiResponseTooLargeError("RDS Data API response exceeded the 1 MiB limit")
                return super().query(sql, parameters)

        class _OversizedDatabase(_HintedDatabase):
            @contextmanager
            def transaction(self):
                with self._database.transaction() as transaction:
                    yield _OversizedTransaction(transaction)

        monkeypatch.setattr(data_api_chat, "_database", lambda: _OversizedDatabase(database))
        service = ConversationService()

        assert [m.id for m in service.get_messages(created.id, owner)] == [f"page-{index}" for index in range(10)]
        assert [m.id for m in service.get_branch_messages(created.id, owner, "page-9")] == [
            f"page-{index}" for index in range(10)
        ]


def test_browser_import_id_cannot_be_reassigned_or_overwritten(conversations, users):
    owner, other = users
    reserved = str(uuid.uuid4())
    turn = [message(content="original")]
    created = conversations.create_conversation(owner, note_id="week", import_id=reserved, messages=turn)
    assert created.id == reserved
    for account in (owner, other):
        with pytest.raises(ConversationIdConflictError):
            conversations.create_conversation(account, note_id="neighbor", import_id=reserved, messages=[message()])
    assert conversations.get_conversation(reserved, other) is None
    assert conversations.get_conversation(reserved, owner).note_id == "week"
    assert [row.content for row in conversations.get_messages(reserved, owner)] == ["original"]


def test_a_conversation_keeps_its_first_turn_with_steps_model_and_status(conversations, users):
    owner, _ = users
    turn = [
        message(str(uuid.uuid4()), content="explain entropy", quoted_text="H(X)"),
        message(
            "m-assistant",
            role="assistant",
            content="Entropy measures uncertainty.",
            model="gpt-5",
            provider="builtin",
            extra_metadata={"steps": [{"kind": "note", "id": "n1", "text": "Reading"}], "rewrite_of": "Old"},
        ),
    ]

    created = conversations.create_conversation(owner, "Entropy", "note-1", model="gpt-5", messages=turn)

    stored = conversations.get_messages(created.id, owner)
    assert [m.id for m in stored] == [turn[0].id, "m-assistant"]
    assert stored[0].quoted_text == "H(X)"
    assert (stored[1].model, stored[1].provider) == ("gpt-5", "builtin")
    assert stored[1].extra_metadata == {"steps": [{"kind": "note", "id": "n1", "text": "Reading"}], "rewrite_of": "Old"}
    assert conversations.get_conversation(created.id, owner).model == "gpt-5"


def test_a_child_message_is_stored_at_least_one_microsecond_after_its_parent(conversations, users):
    owner, _ = users
    parent_time = _now()
    created = conversations.create_conversation(
        owner,
        messages=[NewMessage(id="parent", role="user", content="question", created_at=parent_time)],
    )
    earlier = parent_time - timedelta(hours=1)

    conversations.append_messages(
        created.id,
        owner,
        [
            NewMessage(
                id="child",
                role="assistant",
                content="answer",
                created_at=earlier,
                parent_id="parent",
                parent_specified=True,
            ),
            NewMessage(
                id="grandchild",
                role="user",
                content="follow up",
                created_at=earlier,
                parent_id="child",
                parent_specified=True,
            ),
        ],
    )

    stored = conversations.get_messages(created.id, owner)
    assert [(m.id, m.created_at) for m in stored] == [
        ("parent", parent_time),
        ("child", parent_time + timedelta(microseconds=1)),
        ("grandchild", parent_time + timedelta(microseconds=2)),
    ]


def test_long_and_maximum_multibyte_note_ids_are_stored_and_found_on_each_backend(conversations, users):
    owner, _ = users
    note_ids = [
        f"chat-0123456789ab-{'长' * 70}.md",
        "".join(chr(0x20000 + index) for index in range(MAX_CONVERSATION_NOTE_ID_LENGTH)),
    ]
    assert all(len(note_id) > 64 for note_id in note_ids)
    assert len(note_ids[1]) == MAX_CONVERSATION_NOTE_ID_LENGTH

    for index, note_id in enumerate(note_ids):
        created = conversations.create_conversation(owner, f"note-{index}", note_id, messages=[message()])
        assert conversations.get_conversation(created.id, owner).note_id == note_id
        listed = conversations.list_conversations(owner, note_id=note_id)
        assert [summary.conversation.id for summary in listed] == [created.id]
        assert listed[0].conversation.note_id == note_id


def test_the_list_filters_by_note_pages_and_counts_messages_in_one_pass(conversations, users):
    owner, _ = users
    note_a = str(uuid.uuid4())  # note ids are task uuids
    first = conversations.create_conversation(owner, "a", note_a, messages=[message(), message(role="assistant")])
    second = conversations.create_conversation(owner, "b", note_a)
    other_note = conversations.create_conversation(owner, "c", "note-b")

    everything = conversations.list_conversations(owner)
    assert [s.conversation.id for s in everything] == [other_note.id, second.id, first.id]

    in_note = conversations.list_conversations(owner, note_id=note_a)
    assert [(s.conversation.id, s.message_count) for s in in_note] == [(second.id, 0), (first.id, 2)]

    paged = conversations.list_conversations(owner, limit=1, offset=1)
    assert [s.conversation.id for s in paged] == [second.id]
    assert conversations.list_conversations(owner, note_id="no-note") == []


def _run_chat_sql(sql: str, parameters: dict[str, object]) -> None:
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        with data_api_chat._database().transaction() as transaction:
            transaction.execute(sql, parameters)
        return
    with engine.begin() as connection:
        connection.execute(text(sql), parameters)


def _set_paper_trash_marker(user: str, paper_id: str, *, trashed: bool) -> None:
    if trashed:
        _run_chat_sql(
            "INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at) "
            "VALUES (:user, 'paper', :item, 'Paper', CURRENT_TIMESTAMP)",
            {"user": user, "item": paper_id},
        )
    else:
        _run_chat_sql(
            "DELETE FROM artifact_trash WHERE clerk_user_id = :user AND kind = 'paper' AND item_id = :item",
            {"user": user, "item": paper_id},
        )


def test_a_trashed_paper_hides_its_chats_from_lists_and_search_until_restored(conversations, users):
    owner, other = users
    paper_id = "paper-primary"
    other_paper_id = "paper-secondary"
    paper_chat = conversations.create_conversation(
        owner, "paper chat secretpaper", f"paper/{paper_id}", messages=[message("p1", content="paper question")]
    )
    other_paper_chat = conversations.create_conversation(owner, "other paper secretpaper", f"paper/{other_paper_id}")
    literal_note_chat = conversations.create_conversation(owner, "literal note secretpaper", paper_id)
    foreign_chat = conversations.create_conversation(other, "foreign secretpaper", f"paper/{paper_id}")

    def listed(user, note_id=None):
        return {entry.conversation.id for entry in conversations.list_conversations(user, note_id=note_id)}

    def searched(user):
        return {
            entry.conversation.id
            for entry in conversations.search_conversations(
                user, ConversationSearch(pattern=title_pattern("secretpaper"), username=user)
            )
        }

    assert listed(owner) == {paper_chat.id, other_paper_chat.id, literal_note_chat.id}
    assert listed(owner, note_id=f"paper/{paper_id}") == {paper_chat.id}
    assert searched(owner) == {paper_chat.id, other_paper_chat.id, literal_note_chat.id}

    _run_chat_sql(
        "INSERT INTO artifact_trash (clerk_user_id, kind, item_id, name, deleted_at) "
        "VALUES (:user, 'paper', :item, 'Paper', CURRENT_TIMESTAMP)",
        {"user": owner, "item": paper_id},
    )

    assert listed(owner) == {other_paper_chat.id, literal_note_chat.id}
    assert listed(owner, note_id=f"paper/{paper_id}") == set()
    assert listed(owner, note_id=f"paper/{other_paper_id}") == {other_paper_chat.id}
    assert listed(owner, note_id=paper_id) == {literal_note_chat.id}
    assert listed(other) == {foreign_chat.id}
    assert searched(owner) == {other_paper_chat.id, literal_note_chat.id}
    assert searched(other) == {foreign_chat.id}
    assert conversations.get_conversation(paper_chat.id, owner).title == "paper chat secretpaper"
    assert [m.id for m in conversations.get_messages(paper_chat.id, owner)] == ["p1"]

    _run_chat_sql(
        "DELETE FROM artifact_trash WHERE clerk_user_id = :user AND kind = 'paper' AND item_id = :item",
        {"user": owner, "item": paper_id},
    )

    assert listed(owner) == {paper_chat.id, other_paper_chat.id, literal_note_chat.id}
    assert listed(owner, note_id=f"paper/{paper_id}") == {paper_chat.id}
    assert searched(owner) == {paper_chat.id, other_paper_chat.id, literal_note_chat.id}
    restored = conversations.get_conversation(paper_chat.id, owner)
    assert restored.title == "paper chat secretpaper"
    assert [(m.id, m.content) for m in conversations.get_messages(paper_chat.id, owner)] == [
        ("p1", "paper question")
    ]


def test_a_trashed_papers_chat_neither_counts_nor_is_evicted_until_restored(conversations, users):
    owner, _ = users
    cap = chat_service.MAX_CONVERSATIONS_PER_USER
    paper_id = "paper-cap"
    base = _now() - timedelta(days=2)
    paper_chat = conversations.create_conversation(
        owner,
        "paper chat",
        f"paper/{paper_id}",
        messages=[NewMessage(id="paper-cap-message", role="user", content="kept", created_at=base)],
    )
    visible = [
        conversations.create_conversation(
            owner,
            f"visible {index}",
            "note-a",
            messages=[
                NewMessage(
                    id=f"visible-{index}",
                    role="user",
                    content="visible",
                    created_at=base + timedelta(minutes=index + 1),
                )
            ],
        )
        for index in range(cap - 2)
    ]
    _set_paper_trash_marker(owner, paper_id, trashed=True)

    added = [conversations.create_conversation(owner, f"new {index}", "note-a") for index in range(3)]

    listed = [summary.conversation for summary in conversations.list_conversations(owner, limit=cap)]
    assert len(listed) == cap
    assert {row.id for row in listed} == {row.id for row in visible[1:]} | {row.id for row in added}
    assert conversations.get_conversation(paper_chat.id, owner) is not None
    assert [message.id for message in conversations.get_messages(paper_chat.id, owner)] == ["paper-cap-message"]
    assert get_trash_store().trashed_ids(owner, "conversation") == [visible[0].id]

    _set_paper_trash_marker(owner, paper_id, trashed=False)

    restored = conversations.list_conversations(owner, note_id=f"paper/{paper_id}", limit=cap)
    assert [summary.conversation.id for summary in restored] == [paper_chat.id]
    assert conversations.get_conversation(paper_chat.id, owner).note_id == f"paper/{paper_id}"


def test_other_users_conversations_are_invisible_and_untouchable(conversations, users):
    owner, intruder = users
    created = conversations.create_conversation(owner, "private", "note-a", messages=[message("m1")])

    assert conversations.get_conversation(created.id, intruder) is None
    assert conversations.get_messages(created.id, intruder) == []
    assert conversations.list_conversations(intruder) == []
    assert conversations.append_messages(created.id, intruder, [message("m2")]) is None
    assert conversations.update_conversation(created.id, intruder, title="mine now") is None
    assert [m.id for m in conversations.get_messages(created.id, owner)] == ["m1"]
    assert conversations.get_conversation(created.id, owner).title == "private"


def test_referenced_attachment_ids_exclude_trashed_conversations(
    conversations: ConversationService, users: tuple[str, str]
) -> None:
    owner, _ = users
    candidates = ["att-own", "att-shared"]
    first = conversations.create_conversation(
        owner,
        messages=[message(extra_metadata={"attachments": [{"id": item} for item in candidates]})],
    )
    second = conversations.create_conversation(
        owner,
        messages=[message(extra_metadata={"attachments": [{"id": "att-shared"}]})],
    )

    assert trash.trash_container(owner, "conversation", first.id)
    assert conversations.referenced_attachment_ids(owner, candidates, exclude_trashed=True) == {"att-shared"}
    assert trash.trash_container(owner, "conversation", second.id)
    assert conversations.referenced_attachment_ids(owner, candidates) == set(candidates)
    assert conversations.referenced_attachment_ids(owner, candidates, exclude_trashed=True) == set()


@pytest.mark.parametrize(("kind", "note_id"), [("note", "doc"), ("paper", "paper/doc")])
def test_referenced_attachment_ids_exclude_only_the_owners_trashed_document(
    conversations: ConversationService, users: tuple[str, str], kind: str, note_id: str
) -> None:
    owner, other = users
    candidates = [(owner, "att"), (other, "att")]
    for user, attachment_id in candidates:
        conversations.create_conversation(
            user,
            note_id=note_id,
            messages=[message(extra_metadata={"sources": [{"kind": "attachment", "id": attachment_id}]})],
        )
    pending = conversations.create_conversation(
        owner, note_id=note_id, messages=[message(extra_metadata={"attachments": [{"id": "pending"}]})]
    )
    _run_chat_sql(
        "UPDATE chat_conversations SET legacy_note_state = 'pending' WHERE id = CAST(:id AS text)",
        {"id": pending.id},
    )
    candidates.append((owner, "pending"))

    store = get_trash_store()
    assert store.trash(owner, kind, "doc")
    try:
        assert conversations.referenced_attachment_ids(candidates).pairs == set(candidates)
        live = conversations.referenced_attachment_ids(candidates, exclude_trashed=True)
        assert live.pairs == {(other, "att"), (owner, "pending")}
    finally:
        assert store.restore(owner, kind, "doc")
    assert conversations.referenced_attachment_ids(candidates, exclude_trashed=True).pairs == set(candidates)


def test_referenced_attachment_ids_match_owner_and_candidate_entries(conversations, users):
    owner, other = users
    conversations.create_conversation(
        owner,
        "refs",
        messages=[
            message(
                "m-attached",
                extra_metadata={"attachments": [{"id": "att-own"}, {"id": "att-shared"}]},
            ),
            message(
                "m-sources",
                role="assistant",
                extra_metadata={
                    "sources": [
                        {"kind": "attachment", "id": "att-source"},
                        {"kind": "note", "id": "note-source"},
                        {"kind": "attachment", "id": "att-shared"},
                    ]
                },
            ),
        ],
    )
    conversations.create_conversation(
        other,
        "their refs",
        messages=[message("m-other", extra_metadata={"attachments": [{"id": "att-other"}]})],
    )

    referenced = conversations.referenced_attachment_ids(
        owner,
        ["att-own", "att-source", "att-other", "note-source", "att-shared", "att-missing"],
    )

    assert referenced == {"att-own", "att-source", "att-shared"}
    assert referenced.pairs == frozenset(
        {(owner, "att-own"), (owner, "att-source"), (owner, "att-shared")}
    )

    pairs = conversations.referenced_attachment_ids(
        [(owner, "att-own"), (owner, "att-other"), (other, "att-other"), (owner, "att-shared")]
    )

    assert pairs == {"att-own", "att-other", "att-shared"}
    assert pairs.pairs == frozenset(
        {(owner, "att-own"), (owner, "att-shared"), (other, "att-other")}
    )


def test_creating_beyond_the_cap_evicts_the_least_recently_updated_with_its_messages(conversations, users, monkeypatch):
    owner, other_user = users
    monkeypatch.setattr(chat_service, "MAX_CONVERSATIONS_PER_USER", 3)
    oldest = conversations.create_conversation(owner, "oldest", "note-a", messages=[message("old-1")])
    middle = conversations.create_conversation(owner, "middle", "note-a")
    newest = conversations.create_conversation(owner, "newest", "note-a")
    bystander = conversations.create_conversation(other_user, "theirs")
    # A new turn makes the oldest conversation the most recently updated.
    conversations.append_messages(oldest.id, owner, [message("old-2")])

    fourth = conversations.create_conversation(owner, "fourth", "note-a")

    kept = [s.conversation.id for s in conversations.list_conversations(owner)]
    assert kept == [fourth.id, oldest.id, newest.id]
    assert conversations.get_conversation(middle.id, owner) is None
    assert conversations.get_conversation(bystander.id, other_user) is not None
    assert [m.id for m in conversations.get_messages(oldest.id, owner)] == ["old-1", "old-2"]
    assert get_trash_store().trashed_ids(owner, "conversation") == [middle.id]

    assert trash.trash_container(owner, "conversation", newest.id)
    fifth = conversations.create_conversation(owner, "fifth", "note-a")
    kept = [s.conversation.id for s in conversations.list_conversations(owner)]
    assert kept == [fifth.id, fourth.id, oldest.id]


def test_the_cap_is_fifty_conversations_per_user():
    assert chat_service.MAX_CONVERSATIONS_PER_USER == 50


def test_import_at_capacity_keeps_its_full_activity_time_across_batches(conversations, users, monkeypatch):
    owner, other = users
    total = 120
    monkeypatch.setattr(chat_service, "MAX_CONVERSATIONS_PER_USER", 3)
    start = _now() - timedelta(days=4)
    latest = start + timedelta(days=2)
    bystander = conversations.create_conversation(other, "other")
    for i in range(3):
        # One live conversation is newer than the import. Using the server clock would outrank it.
        when = start + timedelta(days=3 if i == 2 else 1, seconds=i)
        conversations.create_conversation(owner, f"Seed {i}", messages=[NewMessage(str(uuid.uuid4()), "user", "seed", when)])

    history = [
        NewMessage(str(uuid.uuid4()), "user", f"message {i}", start + timedelta(seconds=i) if i < total - 1 else latest)
        for i in range(total)
    ]
    reserved = str(uuid.uuid4())
    conversations.create_conversation(
        owner, "Imported", "week", messages=history[:100], import_id=reserved, import_last_message_at=latest,
    )
    for offset in range(0, total, 100):
        if offset:
            conversations.append_messages(reserved, owner, history[offset:offset + 100])
        live = [entry.conversation for entry in conversations.list_conversations(owner)]
        assert len(live) == 3
        assert live[0].title == "Seed 2" and live[1].id == reserved and live[-1].title == "Seed 1"
        assert live[1].updated_at == latest and live[1].created_at == start
        assert conversations.get_conversation(reserved, other) is None
        assert [entry.conversation.id for entry in conversations.list_conversations(other)] == [bystander.id]
        saved = conversations.get_messages(reserved, owner)
        assert [(m.id, m.content, m.created_at) for m in saved] == [
            (m.id, m.content, m.created_at) for m in history[:offset + 100]
        ]


def test_a_restored_conversation_keeps_its_messages_and_the_next_eviction_spares_it(conversations, users, monkeypatch):
    owner, _ = users
    monkeypatch.setattr(chat_service, "MAX_CONVERSATIONS_PER_USER", 2)
    oldest = conversations.create_conversation(owner, "oldest", messages=[message("old-1")])
    middle = conversations.create_conversation(owner, "middle")
    newest = conversations.create_conversation(owner, "newest")
    user = CurrentUser(clerk_user_id=owner, username=owner, role="user")

    # The user is one over the cap until their next conversation, and the restore brings the messages back.
    assert trash.restore(user, "conversation", oldest.id)
    assert [s.conversation.title for s in conversations.list_conversations(owner)] == ["oldest", "newest", "middle"]
    assert [m.id for m in conversations.get_messages(oldest.id, owner)] == ["old-1"]

    conversations.create_conversation(owner, "fourth")

    # The restored conversation is the most recently updated of the older ones, so the eviction takes
    # the two below it.
    assert conversations.get_conversation(oldest.id, owner) is not None
    assert set(get_trash_store().trashed_ids(owner, "conversation")) == {middle.id, newest.id}


def test_appending_a_turn_adds_messages_updates_the_model_and_moves_the_conversation_up(conversations, users):
    owner, _ = users
    older = conversations.create_conversation(owner, "older", "note-a", messages=[message("a1")])
    newer = conversations.create_conversation(owner, "newer", "note-a")

    summary = conversations.append_messages(
        older.id, owner, [message("a2", role="assistant"), message("a3")], title="Renamed by turn", model="gpt-5"
    )

    assert summary.message_count == 3
    assert (summary.conversation.title, summary.conversation.model) == ("Renamed by turn", "gpt-5")
    assert [m.id for m in conversations.get_messages(older.id, owner)] == ["a1", "a2", "a3"]
    assert [s.conversation.id for s in conversations.list_conversations(owner)] == [older.id, newer.id]


def test_replaying_an_appended_turn_does_not_duplicate_messages(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(owner)
    turn = [message("t-user"), message("t-assistant", role="assistant")]

    conversations.append_messages(created.id, owner, turn)
    summary = conversations.append_messages(created.id, owner, turn)

    assert summary.message_count == 2


def test_a_message_id_owned_by_another_conversation_is_refused_and_nothing_is_written(conversations, users):
    owner, intruder = users
    victim = conversations.create_conversation(owner, messages=[message("taken", content="mine")])
    mine = conversations.create_conversation(intruder)

    with pytest.raises(MessageIdConflictError):
        conversations.append_messages(mine.id, intruder, [message("fresh"), message("taken", content="stolen")])

    assert conversations.get_messages(mine.id, intruder) == []
    assert [m.content for m in conversations.get_messages(victim.id, owner)] == ["mine"]


def test_a_failed_create_leaves_no_conversation_behind(conversations, users):
    owner, intruder = users
    conversations.create_conversation(owner, messages=[message("taken")])

    with pytest.raises(MessageIdConflictError):
        conversations.create_conversation(intruder, "doomed", messages=[message("taken")])

    assert conversations.list_conversations(intruder) == []


def test_message_times_never_run_ahead_of_the_server_clock(conversations, users):
    owner, _ = users
    future = _now() + timedelta(days=30)

    created = conversations.create_conversation(
        owner, messages=[NewMessage(id="f1", role="user", content="q", created_at=future)]
    )

    assert created.updated_at <= _now() + timedelta(seconds=5)


def test_update_changes_only_the_given_fields(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(owner, "Original", model="gpt-4")

    renamed = conversations.update_conversation(created.id, owner, title="Renamed")
    switched = conversations.update_conversation(created.id, owner, model="gpt-5")

    assert (renamed.title, renamed.model) == ("Renamed", "gpt-4")
    assert (switched.title, switched.model) == ("Renamed", "gpt-5")
    assert conversations.update_conversation("missing", owner, title="x") is None


@one_backend
def test_scope_and_instruction_round_trip_and_clear(conversations, users):
    owner, _ = users
    scope = {"note_ids": ["note-1"], "course_ids": ["course-1"]}
    created = conversations.create_conversation(
        owner,
        "Scoped",
        resource_scope=scope,
        custom_instruction="Terse",
    )

    assert created.resource_scope == scope
    assert created.custom_instruction == "Terse"
    fetched = conversations.get_conversation(created.id, owner)
    assert fetched.resource_scope == scope
    assert fetched.custom_instruction == "Terse"
    summary = conversations.list_conversations(owner)[0].conversation
    assert summary.resource_scope == scope
    assert summary.custom_instruction == "Terse"

    updated_scope = {"note_ids": [], "course_ids": ["course-2"]}
    scope_only = conversations.update_conversation(created.id, owner, resource_scope=updated_scope)
    assert scope_only.resource_scope == updated_scope
    assert scope_only.custom_instruction == "Terse"

    cleared = conversations.update_conversation(created.id, owner, resource_scope=None, custom_instruction=None)
    assert cleared.resource_scope is None
    assert cleared.custom_instruction is None
    untouched = conversations.update_conversation(created.id, owner, title="Renamed")
    assert untouched.title == "Renamed"
    assert untouched.resource_scope is None
    assert untouched.custom_instruction is None


def test_renaming_or_switching_the_model_leaves_the_recency_order_alone(conversations, users):
    owner, _ = users
    older = conversations.create_conversation(owner, "older", "note-a", messages=[message("r1")])
    newer = conversations.create_conversation(owner, "newer", "note-a", messages=[message("r2")])

    conversations.update_conversation(older.id, owner, title="Renamed")
    conversations.update_conversation(older.id, owner, model="gpt-5")

    assert [s.conversation.id for s in conversations.list_conversations(owner)] == [newer.id, older.id]


def test_a_turn_stamped_in_the_past_does_not_move_a_conversation_down(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(owner, "chat", "note-a", messages=[message("p1")])
    stale = NewMessage(id="p2", role="user", content="late", created_at=created.updated_at - timedelta(days=1))

    summary = conversations.append_messages(created.id, owner, [stale])

    assert summary.conversation.updated_at >= created.updated_at


def test_a_trashed_conversation_is_hidden_from_every_read_and_restorable(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(owner, "Trash me", "note-a", messages=[message("t1")])
    user = CurrentUser(clerk_user_id=owner, username=owner, role="user")

    assert trash.trash_container(owner, "conversation", created.id)

    assert conversations.get_conversation(created.id, owner) is None
    assert conversations.list_conversations(owner) == []
    assert conversations.update_conversation(created.id, owner, title="rename") is None
    assert conversations.append_messages(created.id, owner, [message("t2")]) is None
    assert conversations.get_messages(created.id, owner) == []
    # The count and the first-user-message lookup read the same gate on both backends.
    assert conversations.get_message_count(created.id, owner) == 0
    assert conversations.is_first_user_message(created.id, owner) is True
    store = get_trash_store()
    assert store.is_trashed(owner, "conversation", created.id)
    assert store.trashed_ids(owner, "conversation") == [created.id]

    assert trash.restore(user, "conversation", created.id)

    restored = conversations.get_conversation(created.id, owner)
    assert restored is not None and restored.title == "Trash me"
    assert store.is_trashed(owner, "conversation", created.id) is False
    assert conversations.get_message_count(created.id, owner) == 1
    assert conversations.is_first_user_message(created.id, owner) is False


def test_branches_keep_their_parent_and_sibling_usage(conversations, users):
    owner, _ = users
    usage = {"prompt_tokens": 12, "completion_tokens": 34}
    created = conversations.create_conversation(
        owner,
        messages=[
            message("q1"),
            message("a1", role="assistant", parent_id="q1", extra_metadata={"usage": usage}),
        ],
    )

    conversations.append_messages(
        created.id,
        owner,
        [message("a2", role="assistant", parent_id="q1", extra_metadata={"usage": {"prompt_tokens": 9}})],
    )
    conversations.append_messages(created.id, owner, [message("q2", parent_id="a1")])

    stored = conversations.get_messages(created.id, owner)
    assert [(m.id, m.parent_id) for m in stored] == [("q1", None), ("a1", "q1"), ("a2", "q1"), ("q2", "a1")]
    assert stored[1].extra_metadata == {"usage": usage}


def test_a_message_parent_must_be_an_earlier_message_of_the_same_conversation(conversations, users):
    owner, intruder = users
    other = conversations.create_conversation(intruder, messages=[message("foreign")])
    created = conversations.create_conversation(owner)

    for bad in (
        [message("a", role="assistant", parent_id="missing")],
        [message("a", role="assistant", parent_id="foreign")],
        [message("a", role="assistant", parent_id="b"), message("b", role="user", parent_id="a")],
    ):
        with pytest.raises(MessageParentError):
            conversations.append_messages(created.id, owner, bad)
    assert conversations.get_messages(created.id, owner) == []
    assert [m.id for m in conversations.get_messages(other.id, intruder)] == ["foreign"]


def test_replacing_a_branch_drops_that_branch_and_keeps_its_siblings(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(
        owner,
        messages=[
            message("q1"),
            message("a1", role="assistant", parent_id="q1"),
            message("a2", role="assistant", parent_id="q1", extra_metadata={"status": "failed"}),
            message("q2", parent_id="a2"),
            message("a2-retry", role="assistant", parent_id="q2"),
        ],
    )

    summary = conversations.append_messages(
        created.id,
        owner,
        [message("q2", parent_id="q1"), message("a2-fixed", role="assistant", parent_id="q2")],
        replace_from="a2",
    )

    assert summary.message_count == 4
    assert [(m.id, m.parent_id) for m in conversations.get_messages(created.id, owner)] == [
        ("q1", None),
        ("a1", "q1"),
        ("q2", "q1"),
        ("a2-fixed", "q2"),
    ]


def test_feedback_is_set_changed_and_cleared_on_assistant_messages_only(conversations, users):
    owner, intruder = users
    created = conversations.create_conversation(
        owner,
        messages=[message("q1"), message("a1", role="assistant", parent_id="q1")],
    )

    liked = conversations.set_message_feedback(created.id, "a1", owner, rating="up")
    assert (liked.feedback_rating, liked.feedback_reason) == ("up", None)

    disliked = conversations.set_message_feedback(created.id, "a1", owner, rating="down", reason="missed the proof")
    assert (disliked.feedback_rating, disliked.feedback_reason) == ("down", "missed the proof")
    stored = conversations.get_messages(created.id, owner)[1]
    assert (stored.feedback_rating, stored.feedback_reason) == ("down", "missed the proof")

    with pytest.raises(MessageFeedbackTargetError):
        conversations.set_message_feedback(created.id, "q1", owner, rating="up")
    assert conversations.set_message_feedback(created.id, "a1", intruder, rating="up") is None
    assert conversations.set_message_feedback(created.id, "missing", owner, rating="up") is None
    assert conversations.get_messages(created.id, owner)[1].feedback_rating == "down"

    trash.trash_container(owner, "conversation", created.id)
    assert conversations.set_message_feedback(created.id, "a1", owner, rating="up") is None
    assert trash.restore(CurrentUser(clerk_user_id=owner, username=owner, role="user"), "conversation", created.id)

    cleared = conversations.set_message_feedback(created.id, "a1", owner, rating=None, reason="ignored")
    assert (cleared.feedback_rating, cleared.feedback_reason) == (None, None)
    stored = conversations.get_messages(created.id, owner)[1]
    assert (stored.feedback_rating, stored.feedback_reason) == (None, None)


def test_a_long_conversation_reads_and_exports_its_full_history(conversations, users):
    owner, _ = users
    start = _now() - timedelta(hours=2)
    turns = []
    parent_id = None
    for index in range(150):
        role = "user" if index % 2 == 0 else "assistant"
        message_id = f"long-{index}"
        turns.append(
            NewMessage(
                id=message_id,
                role=role,
                content=f"message {index}",
                parent_id=parent_id,
                created_at=start + timedelta(seconds=index),
            )
        )
        parent_id = message_id
    created = conversations.create_conversation(owner, "Long thread", messages=turns)

    stored = conversations.get_messages(created.id, owner)
    assert len(stored) == 150
    assert [m.id for m in stored] == [f"long-{index}" for index in range(150)]

    leaf_path = conversations.get_branch_messages(created.id, owner, "long-149")
    assert [m.id for m in leaf_path] == [f"long-{index}" for index in range(150)]
    newest_path = conversations.get_branch_messages(created.id, owner, None)
    assert [m.id for m in newest_path] == [f"long-{index}" for index in range(150)]


def test_editing_the_first_question_keeps_a_true_sibling_root(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(
        owner,
        "Entropy",
        messages=[
            message("q1"),
            message("a1", role="assistant", parent_id="q1"),
        ],
    )

    conversations.append_messages(
        created.id,
        owner,
        [
            message("q1-edited", parent_id=None, parent_specified=True, content="edited first question"),
            message("a1-edited", role="assistant", parent_id="q1-edited", content="edited answer"),
        ],
    )

    stored = conversations.get_messages(created.id, owner)
    assert [(m.id, m.parent_id) for m in stored] == [
        ("q1", None),
        ("a1", "q1"),
        ("q1-edited", None),
        ("a1-edited", "q1-edited"),
    ]
    original = conversations.get_branch_messages(created.id, owner, "a1")
    assert [m.id for m in original] == ["q1", "a1"]
    edited = conversations.get_branch_messages(created.id, owner, "a1-edited")
    assert [m.id for m in edited] == ["q1-edited", "a1-edited"]


def test_messages_without_a_parent_from_old_clients_join_the_timeline(conversations, users):
    owner, _ = users
    created = conversations.create_conversation(
        owner,
        messages=[message("q1", parent_specified=True), message("a1", role="assistant", parent_id="q1")],
    )

    conversations.append_messages(
        created.id,
        owner,
        [
            message("q2", parent_id=None, parent_specified=False, content="legacy follow-up"),
            message("a2", role="assistant", parent_id="q2", content="legacy answer"),
        ],
    )
    conversations.append_messages(created.id, owner, [message("q3", parent_id=None, parent_specified=False)])

    stored = conversations.get_messages(created.id, owner)
    assert [(m.id, m.parent_id) for m in stored] == [
        ("q1", None),
        ("a1", "q1"),
        ("q2", "a1"),
        ("a2", "q2"),
        ("q3", "a2"),
    ]
    assert [m.id for m in conversations.get_branch_messages(created.id, owner, "q3")] == [
        "q1",
        "a1",
        "q2",
        "a2",
        "q3",
    ]
