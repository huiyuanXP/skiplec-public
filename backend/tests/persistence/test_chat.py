"""Behavioral tests for the Data API chat repository."""

from contextlib import contextmanager

from app.persistence import chat

CONVERSATION_ROW = {
    "id": "conv-1",
    "clerk_user_id": "user_smoke",
    "title": "New Chat",
    "note_id": None,
    "created_at": "2026-08-20T00:00:00+00:00",
    "updated_at": "2026-08-20T00:00:00+00:00",
}

MESSAGE_ROW = {
    "id": "msg-1",
    "conversation_id": "conv-1",
    "clerk_user_id": "user_smoke",
    "role": "user",
    "content": "hello",
    "model": None,
    "provider": None,
    "quoted_text": None,
    "extra_metadata": '{"x": 1}',
    "created_at": "2026-08-20T00:00:00+00:00",
}


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return list(self.database.rows)

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return 1


class _FakeDatabase:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)


def test_create_conversation_returns_row(monkeypatch):
    database = _FakeDatabase([CONVERSATION_ROW])
    monkeypatch.setattr(chat, "_database", lambda: database)

    row = chat.create_conversation("user_smoke", "Hello", "note-1")

    assert row.id == "conv-1"
    sql, parameters = database.calls[0]
    assert "INSERT INTO chat_conversations" in sql
    assert parameters["clerk_user_id"] == "user_smoke"
    assert parameters["title"] == "Hello"
    assert parameters["note_id"] == "note-1"


def test_get_conversation_queries_owner(monkeypatch):
    database = _FakeDatabase([CONVERSATION_ROW])
    monkeypatch.setattr(chat, "_database", lambda: database)

    row = chat.get_conversation("conv-1", "user_smoke")

    assert row is not None
    sql, parameters = database.calls[0]
    assert "WHERE id = CAST(:id AS text)" in sql
    assert parameters["clerk_user_id"] == "user_smoke"


def test_add_message_encodes_metadata(monkeypatch):
    database = _FakeDatabase([MESSAGE_ROW])
    monkeypatch.setattr(chat, "_database", lambda: database)

    row = chat.add_message(
        conversation_id="conv-1",
        clerk_user_id="user_smoke",
        role="user",
        content="hello",
        extra_metadata={"x": 1},
    )

    assert row.id == "msg-1"
    touch_sql, touch_parameters = database.calls[0]
    assert "UPDATE chat_conversations" in touch_sql
    assert touch_parameters["clerk_user_id"] == "user_smoke"
    inserts = [(sql, parameters) for sql, parameters in database.calls if "INSERT INTO chat_messages" in sql]
    assert len(inserts) == 1
    assert inserts[0][1]["extra_metadata"] == '{"x":1}'


def test_folder_filter_matches_the_paper_chats_inside_the_folder(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(chat, "_database", lambda: database)

    chat.search_conversations(
        "user_smoke",
        chat.ConversationSearch(
            username="user_smoke",
            folder_id="paper-folder",
            paper_folders=chat.ContainerPapers(
                matching=("paper/p1",), contained=("paper/p1", "paper/p2")
            ),
        ),
    )

    sql, parameters = database.calls[0]
    assert ":folder_id_matching_papers AS jsonb" in sql
    assert parameters["folder_id_matching_papers"] == '["paper/p1"]'
    assert parameters["folder_id"] == "paper-folder"


def test_an_empty_folder_filter_excludes_paper_chats_inside_a_folder(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(chat, "_database", lambda: database)

    chat.search_conversations(
        "user_smoke",
        chat.ConversationSearch(
            username="user_smoke",
            folder_id="",
            paper_folders=chat.ContainerPapers(contained=("paper/p1", "paper/p2")),
        ),
    )

    sql, parameters = database.calls[0]
    assert ":folder_id_contained_papers AS jsonb" in sql
    assert parameters["folder_id_contained_papers"] == '["paper/p1", "paper/p2"]'
