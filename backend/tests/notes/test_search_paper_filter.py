"""Search excludes uploaded paper ids with one JSON parameter on both SQL paths."""

from contextlib import contextmanager


def test_search_passes_paper_ids_as_one_json_parameter(monkeypatch):
    from app.notes import search_index

    calls = []

    class Transaction:
        def execute(self, sql, parameters=None):
            return 1

        def query(self, sql, parameters=None):
            calls.append((sql, parameters))
            return []

    class Database:
        @contextmanager
        def transaction(self):
            yield Transaction()

    monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(search_index, "_database", lambda: Database())
    monkeypatch.setattr(search_index, "paper_document_ids", lambda _username: {"paper-b", "paper-a"})

    search_index.search("owner", "clerk-owner", "needle", "all", None, None, 0, 20)

    sql, params = calls[-1]
    assert "jsonb_array_elements_text(CAST(:paper_ids AS jsonb))" in sql
    assert params["paper_ids"] == '["paper-a", "paper-b"]'
    assert not any(name.startswith("paper_id_") for name in params)


def test_search_excludes_paper_rows_on_sqlite(monkeypatch):
    from sqlmodel import SQLModel, create_engine

    from app.core.db_models import NoteSearchDocument, NoteSearchState, NoteTrash, TaskJob
    from app.notes import search_index

    sqlite_engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        sqlite_engine, tables=[TaskJob.__table__, NoteTrash.__table__, NoteSearchDocument.__table__, NoteSearchState.__table__]
    )
    monkeypatch.setattr(search_index, "engine", sqlite_engine)
    monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    monkeypatch.setattr(search_index, "paper_document_ids", lambda _username: {"paper-task"})

    search_index.upsert_note("sqlite-owner", "note-task", "note.md", "needle note")
    with search_index._transaction() as tx:
        tx.execute(
            """INSERT INTO note_search_documents
            (username, task_id, file_name, title, note_type, content, search_text, deleted, dirty, modified_at)
            VALUES (:username, CAST(:task_id AS text), :file_name, :title, 'markdown', :content, :content, FALSE, FALSE, 1)""",
            {
                "username": "sqlite-owner",
                "task_id": "paper-task",
                "file_name": "paper.md",
                "title": "paper",
                "content": "needle paper",
            },
        )

    results = search_index.search("sqlite-owner", "clerk-sqlite", "needle", "all", None, None, 0, 20)["results"]

    assert [row["task_id"] for row in results] == ["note-task"]
