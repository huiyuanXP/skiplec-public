"""Persistent note search behavior through the authenticated API."""

from unittest.mock import Mock


def test_search_backfills_once_and_matches_literal_unicode(authenticated_client, created_test_user, monkeypatch):
    import app.notes.routes as routes
    from app.notes.note_helpers import NoteItem

    listing = Mock(return_value=[NoteItem(task_id="search-a", file_name="note.md", mtime=0, size=30)])
    monkeypatch.setattr(routes, "list_user_notes", listing)
    import app.notes.note_helpers as helpers

    reads = []

    def read(*args, **kwargs):
        reads.append(args)
        return "# 中文课程\n\nNotes contain 100%_literal and Straße."

    monkeypatch.setattr(helpers, "_read_file_content", read)
    response = authenticated_client.get("/api/html_notes/search", params={"q": "STRASSE", "scope": "all"})
    assert response.status_code == 200
    assert response.json()["results"][0]["task_id"] == "search-a"
    assert response.json()["index_status"] == "ready"
    response = authenticated_client.get("/api/html_notes/search", params={"q": "100%_literal", "scope": "all"})
    assert len(response.json()["results"]) == 1
    assert len(reads) == 1
    assert listing.call_count == 1
    response = authenticated_client.get(
        "/api/html_notes/search", params={"q": "中文", "scope": "file", "task_id": "search-a", "file_name": "note.md"}
    )
    assert len(response.json()["results"]) == 1
    response = authenticated_client.get("/api/html_notes/search", params={"q": "%missing_", "scope": "all"})
    assert response.json()["results"] == []


def test_search_requires_auth_and_scope_anchor(client, authenticated_client):
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as unauthenticated:
        assert unauthenticated.get("/api/html_notes/search", params={"q": "notes"}).status_code == 401
    assert (
        authenticated_client.get("/api/html_notes/search", params={"q": "notes", "scope": "folder"}).status_code == 422
    )


def test_projection_tracks_updates_rename_delete_and_tenant_isolation(
    authenticated_client, created_test_user, monkeypatch, tmp_path
):
    from app.notes import note_helpers, note_store, search_index

    username = created_test_user
    search_index.mark_ready(username)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    note_store.save_note(username, "live-note", "# Initial biology", source="import", file_name="biology.md")
    search_index.upsert_note("different-owner", "private-note", "private.md", "SECRET biology")

    def search(q, **kwargs):
        return authenticated_client.get("/api/html_notes/search", params={"q": q, "scope": "all", **kwargs})

    assert [r["task_id"] for r in search("biology").json()["results"]] == ["live-note"]
    note_store.save_note(username, "live-note", "# Updated chemistry", source="edit", file_name="chemistry.md")
    assert search("biology").json()["results"] == []
    assert search("chemistry").json()["results"][0]["file_name"] == "chemistry.md"
    search_index.upsert_note(username, "live-note", "old.md", "stale biology", historical=True)
    assert search("biology").json()["results"] == []
    search_index.delete_note(username, "live-note")
    search_index.upsert_note(username, "live-note", "old.md", "stale chemistry", historical=True)
    assert search("chemistry").json()["results"] == []
    assert search("SECRET", scope="file", task_id="private-note").status_code == 404


def test_folder_scope_uses_current_metadata_and_paginates(authenticated_client, created_test_user):
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import NoteFolder, TaskJob
    from app.notes import search_index

    username = created_test_user
    clerk_id = f"clerk_{username}"
    with Session(engine) as session:
        folder = NoteFolder(id="search-folder", clerk_user_id=clerk_id, name="Course")
        session.add(folder)
        session.commit()
        for task_id, folder_id in [("folder-a", "search-folder"), ("folder-b", "search-folder"), ("folder-c", None)]:
            session.add(
                TaskJob(id=task_id, clerk_user_id=clerk_id, type="notes", status="completed", folder_id=folder_id)
            )
        session.commit()
    for task_id in ["folder-a", "folder-b", "folder-c"]:
        search_index.upsert_note(username, task_id, f"{task_id}.md", "shared keyword", modified_at=1_700_000_000)
    search_index.mark_ready(username)
    response = authenticated_client.get(
        "/api/html_notes/search", params={"q": "keyword", "scope": "folder", "task_id": "folder-a", "limit": 1}
    )
    assert response.status_code == 200
    assert response.json()["has_more"] is True
    assert [r["task_id"] for r in response.json()["results"]] == ["folder-a"]
    response = authenticated_client.get(
        "/api/html_notes/search", params={"q": "keyword", "scope": "folder", "task_id": "folder-c"}
    )
    assert [r["task_id"] for r in response.json()["results"]] == ["folder-c"]
    response = authenticated_client.patch("/api/html_notes/task/folder-b/folder", json={"folder_id": None})
    assert response.status_code == 200
    response = authenticated_client.get(
        "/api/html_notes/search", params={"q": "keyword", "scope": "folder", "task_id": "folder-a"}
    )
    assert [r["task_id"] for r in response.json()["results"]] == ["folder-a"]
    with Session(engine) as session:
        for task_id in ["folder-a", "folder-b", "folder-c"]:
            session.delete(session.get(TaskJob, task_id))
        session.delete(session.get(NoteFolder, "search-folder"))
        session.commit()


def test_historical_index_resumes_after_transient_storage_failure(authenticated_client, created_test_user, monkeypatch):
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM note_search_states WHERE username=:username"), {"username": created_test_user}
        )
    listing = Mock(
        return_value=[NoteItem(task_id=f"batch-{i}", file_name="note.md", mtime=0, size=10) for i in range(21)]
    )
    monkeypatch.setattr(routes, "list_user_notes", listing)
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args: "batch keyword")
    response = authenticated_client.get("/api/html_notes/search", params={"q": "keyword", "scope": "all"})
    assert response.json()["index_status"] == "building"
    assert response.json()["indexed_remaining"] == 1

    def unavailable(*args):
        raise OSError("storage unavailable")

    monkeypatch.setattr(note_helpers, "_read_file_content", unavailable)
    response = authenticated_client.get("/api/html_notes/search", params={"scope": "all"})
    assert response.status_code == 200
    assert response.json()["index_status"] == "building"
    assert response.json()["indexed_remaining"] == 1
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args: "batch keyword")
    response = authenticated_client.get("/api/html_notes/search", params={"q": "keyword", "scope": "all", "limit": 50})
    assert response.json()["index_status"] == "ready"
    assert len([r for r in response.json()["results"] if r["task_id"].startswith("batch-")]) == 21


def test_html_ignores_scripts_and_preserves_markdown_preference():
    from app.notes import search_index

    search_index.upsert_note(
        "html-owner", "html-task", "note.html", "<title>History</title><script>private-code</script><p>历史 lesson</p>"
    )
    assert search_index.search("html-owner", "clerk_html", "历史", "all", None, None, 0, 20)["results"]
    assert search_index.search("html-owner", "clerk_html", "private-code", "all", None, None, 0, 20)["results"] == []
    search_index.upsert_note("html-owner", "html-task", "note.md", "Markdown chosen")
    search_index.upsert_note("html-owner", "html-task", "note.html", "HTML alternative")
    assert (
        search_index.search("html-owner", "clerk_html", "chosen", "all", None, None, 0, 20)["results"][0]["note_type"]
        == "markdown"
    )


def test_data_api_chunks_atomic_writes_and_bounds_query_results(monkeypatch):
    from contextlib import contextmanager

    from app.notes import search_index

    calls = []

    class Transaction:
        def execute(self, sql, parameters=None):
            calls.append((sql, parameters))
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
    search_index.upsert_note("owner", "task", "note.md", "汉" * 250_000)
    chunks = [params["content"] for sql, params in calls if "UPDATE note_search_documents SET content" in sql]
    assert "".join(chunks) == "note\n" + "汉" * 250_000
    assert len(chunks) == 3
    search_index.search("owner", "clerk-owner", "100%_", "all", None, None, 0, 20)
    sql, params = calls[-1]
    assert "substr(d.content" in sql
    assert "LIKE :pattern ESCAPE '!'" in sql
    assert params["pattern"] == "%100!%!_%"
    assert params["limit"] == 21


def _check_inline_candidates():
    from app.notes import search_index

    owner = "inline-owner"
    content = "物理**内存**，a_b~~c~~==d==`e`，分[页](url)表，页<b>框</b>，100%**off**。"
    content += "虚拟[内存](https://en.wikipedia.org/wiki/Memory_(computing))管理。"
    search_index.upsert_note(owner, "match", "note.md", content)
    search_index.upsert_note(owner, "other", "note.md", "虚拟机，a b c d e，100Xoff。")
    for query in ("物理内存", "ab*cde", "分页表", "页框", "100%_off", "虚拟内存管理"):
        args = (owner, "inline-subject", query, "all", None, None, 0, 20)
        assert search_index.search(*args)["results"] == []
        hits = search_index.search(*args, ignore_inline_markup=True)["results"]
        assert [row["task_id"] for row in hits] == ["match"]


def test_postgres_inline_candidates():
    _check_inline_candidates()


def test_data_api_inline_candidates(monkeypatch):
    from app.notes import search_index
    from tests.notes.data_api_scratch import scratch_database

    with scratch_database("test_inline_search_data_api", "note_search_documents") as database:
        monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "data_api")
        monkeypatch.setattr(search_index, "_database", lambda: database)
        _check_inline_candidates()


def test_sqlite_search_uses_same_literal_unicode_contract(monkeypatch):
    from sqlmodel import SQLModel, create_engine

    from app.core.db_models import NoteSearchDocument, NoteSearchState, NoteTrash, TaskJob
    from app.notes import search_index

    sqlite_engine = create_engine("sqlite://")
    SQLModel.metadata.create_all(
        sqlite_engine,
        tables=[TaskJob.__table__, NoteTrash.__table__, NoteSearchDocument.__table__, NoteSearchState.__table__],
    )
    monkeypatch.setattr(search_index, "engine", sqlite_engine)
    monkeypatch.setattr(search_index.settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    search_index.upsert_note("owner", "task", "note.md", "中文 STRASSE 100%_")
    assert search_index.search("owner", "subject", "straße", "all", None, None, 0, 20)["results"]
    assert search_index.search("owner", "subject", "100%_", "all", None, None, 0, 20)["results"]
    assert search_index.search("owner", "subject", "100__", "all", None, None, 0, 20)["results"] == []
    _check_inline_candidates()


def test_failed_index_update_repairs_from_persisted_note(
    authenticated_client, created_test_user, monkeypatch, tmp_path
):
    from app.notes import note_helpers, note_store, routes, search_index
    from app.notes.note_helpers import NoteItem

    username = created_test_user
    search_index.upsert_note(username, "repair-note", "UniqueTitle.md", "previous text")
    search_index.mark_ready(username)
    assert search_index.search(username, f"clerk_{username}", "UniqueTitle", "all", None, None, 0, 20)["results"]
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    original = search_index.upsert_note

    def fail(*args, **kwargs):
        raise RuntimeError("Database transient error")

    monkeypatch.setattr(search_index, "upsert_note", fail)
    note_store.save_note(username, "repair-note", "recovered content", source="edit", file_name="UniqueTitle.md")
    assert (tmp_path / "UniqueTitle.md").read_text() == "recovered content"
    monkeypatch.setattr(search_index, "upsert_note", original)
    monkeypatch.setattr(
        routes,
        "list_user_notes",
        Mock(return_value=[NoteItem(task_id="repair-note", file_name="UniqueTitle.md", mtime=0, size=10)]),
    )
    response = authenticated_client.get("/api/html_notes/search", params={"q": "recovered", "scope": "all"})
    assert response.status_code == 200
    assert response.json()["index_status"] == "ready"
    assert response.json()["results"][0]["task_id"] == "repair-note"


def test_successful_save_commits_a_durable_projection_marker_before_the_note_write(
    created_test_user, monkeypatch, tmp_path
):
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import note_helpers, note_store, search_index

    username = created_test_user
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    events: list[tuple[str, bool | None]] = []
    original_begin = search_index.begin_update
    original_write = note_store._write_note_content

    def record_begin(username_arg, task_id, file_name, *, independent=False):
        events.append(("begin_update", independent))
        return original_begin(username_arg, task_id, file_name, independent=independent)

    def record_write(*args, **kwargs):
        with engine.connect() as connection:
            dirty = connection.execute(
                text("SELECT dirty FROM note_search_documents WHERE username=:username AND task_id=:task_id"),
                {"username": username, "task_id": "lock-transaction-note"},
            ).scalar_one()
        events.append(("write_note", dirty))
        return original_write(*args, **kwargs)

    monkeypatch.setattr(search_index, "begin_update", record_begin)
    monkeypatch.setattr(note_store, "_write_note_content", record_write)
    note_store.save_note(
        username,
        "lock-transaction-note",
        "saved with a durable marker",
        source="import",
        file_name="LockTransaction.md",
    )

    assert events == [("begin_update", True), ("write_note", True)]


def test_independent_projection_marker_commits_while_an_outer_transaction_is_active(
    created_test_user, monkeypatch
):
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import search_index

    username = created_test_user
    with engine.connect() as outer:
        transaction = outer.begin()
        monkeypatch.setattr(search_index, "active_transaction", lambda: outer)
        try:
            search_index.begin_update(
                username, "independent-marker", "Independent.md", independent=True
            )
            with engine.connect() as probe:
                dirty = probe.execute(
                    text("SELECT dirty FROM note_search_documents WHERE username=:username AND task_id=:task_id"),
                    {"username": username, "task_id": "independent-marker"},
                ).scalar_one()
            assert dirty is True
        finally:
            transaction.rollback()


def test_note_body_write_failure_leaves_projection_dirty(created_test_user, monkeypatch, tmp_path):
    import pytest
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import note_helpers, note_store

    username = created_test_user
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))

    def fail_write(*args, **kwargs):
        raise RuntimeError("note body write failed")

    monkeypatch.setattr(note_store, "_write_note_content", fail_write)
    with pytest.raises(RuntimeError, match="note body write failed"):
        note_store.save_note(
            username,
            "write-fail-note",
            "never stored",
            source="edit",
            file_name="WriteFail.md",
        )
    with engine.connect() as connection:
        dirty = connection.execute(
            text("SELECT dirty FROM note_search_documents WHERE username=:username AND task_id=:task_id"),
            {"username": username, "task_id": "write-fail-note"},
        ).scalar_one()
    assert dirty is True


def test_version_write_failure_leaves_projection_dirty_and_backfill_repairs(
    authenticated_client, created_test_user, monkeypatch, tmp_path
):
    import pytest
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import note_helpers, note_store, routes, search_index
    from app.notes.note_helpers import NoteItem

    username = created_test_user
    search_index.upsert_note(username, "version-fail-note", "VersionFail.md", "previous text")
    search_index.mark_ready(username)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    (tmp_path / "VersionFail.md").write_text("recovered content", encoding="utf-8")

    def fail_version(*args, **kwargs):
        raise RuntimeError("version write failed")

    original_set_version = note_helpers._set_note_version
    monkeypatch.setattr(note_helpers, "_set_note_version", fail_version)
    with pytest.raises(RuntimeError, match="version write failed"):
        note_store.save_note(
            username,
            "version-fail-note",
            "rejected content",
            source="edit",
            file_name="VersionFail.md",
        )

    with engine.connect() as connection:
        dirty = connection.execute(
            text(
                "SELECT dirty FROM note_search_documents WHERE username=:username AND task_id=:task_id"
            ),
            {"username": username, "task_id": "version-fail-note"},
        ).scalar_one()
    assert dirty is True
    assert (tmp_path / "VersionFail.md").read_text(encoding="utf-8") == "recovered content"

    monkeypatch.setattr(note_helpers, "_set_note_version", original_set_version)
    monkeypatch.setattr(
        routes,
        "list_user_notes",
        Mock(return_value=[NoteItem(task_id="version-fail-note", file_name="VersionFail.md", mtime=0, size=10)]),
    )
    response = authenticated_client.get("/api/html_notes/search", params={"q": "recovered", "scope": "all"})
    assert response.status_code == 200
    assert response.json()["index_status"] == "ready"
    assert response.json()["results"][0]["task_id"] == "version-fail-note"


def test_note_writes_survive_search_projection_outage(monkeypatch, tmp_path):
    """The search projection is derived data; its outage must not fail or skip note storage writes."""
    from contextlib import contextmanager

    from app.notes import note_helpers, note_store, search_index
    from app.shared.path_helper import UniversalFileHandler

    @contextmanager
    def unavailable():
        raise RuntimeError('relation "note_search_documents" does not exist')
        yield

    monkeypatch.setattr(search_index, "_transaction", unavailable)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))

    note_store.save_note("owner", "task", "# kept", source="import", file_name="note.md")
    assert (tmp_path / "note.md").read_text() == "# kept"
    note_helpers._delete_note_file("owner", "task", "note.md")
    assert not (tmp_path / "note.md").exists()

    monkeypatch.setattr(
        UniversalFileHandler, "_get_s3_key_from_path", staticmethod(lambda path: "users/owner/tasks/task/note.html")
    )
    monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(lambda *args, **kwargs: True))
    assert UniversalFileHandler.write_file(str(tmp_path / "note.html"), "<p>kept</p>") is True
    assert (tmp_path / "note.html").read_text() == "<p>kept</p>"


def _reset_index_state(username):
    from sqlalchemy import text

    from app.core.db import engine

    with engine.begin() as connection:
        connection.execute(text("DELETE FROM note_search_states WHERE username=:username"), {"username": username})


def test_unreadable_historical_note_is_tombstoned_until_rewritten(
    authenticated_client, created_test_user, monkeypatch, tmp_path
):
    from app.notes import note_helpers, note_store, routes
    from app.notes.note_helpers import NoteItem

    username = created_test_user
    _reset_index_state(username)
    listing = Mock(
        return_value=[
            NoteItem(task_id="unreadable-note", file_name="legacy.md", mtime=0, size=10),
            NoteItem(task_id="readable-note", file_name="note.md", mtime=0, size=10),
        ]
    )
    monkeypatch.setattr(routes, "list_user_notes", listing)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    reads = []

    def read(owner, task_id, file_name, byte_limit=None):
        reads.append(task_id)
        return None if task_id == "unreadable-note" else "readable keyword"

    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    for _ in range(2):
        response = authenticated_client.get(
            "/api/html_notes/search", params={"q": "keyword", "scope": "file", "task_id": "readable-note"}
        )
        assert response.status_code == 200
        assert response.json()["index_status"] == "ready"
        assert [r["task_id"] for r in response.json()["results"]] == ["readable-note"]
    assert reads.count("unreadable-note") == 1

    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    note_store.save_note(username, "unreadable-note", "# Restored keyword", source="edit", file_name="legacy.md")
    response = authenticated_client.get("/api/html_notes/search", params={"q": "restored", "scope": "all"})
    assert [r["task_id"] for r in response.json()["results"]] == ["unreadable-note"]


def test_object_storage_backfill_tombstones_missing_and_retries_transient_reads(
    authenticated_client, created_test_user, monkeypatch
):
    from botocore.exceptions import ClientError, EndpointConnectionError

    import app.shared.s3_service as s3_module
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    username = created_test_user
    _reset_index_state(username)
    monkeypatch.setattr(
        routes,
        "list_user_notes",
        Mock(
            return_value=[
                NoteItem(task_id="missing-object", file_name="note.md", mtime=0, size=10),
                NoteItem(task_id="flaky-object", file_name="note.md", mtime=0, size=10),
                NoteItem(task_id="stored-object", file_name="note.md", mtime=0, size=10),
            ]
        ),
    )
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args: None)
    storage_up = {"flaky": False}

    class Client:
        def get_object(self, Bucket, Key):
            if "/missing-object/" in Key:
                raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
            if "/flaky-object/" in Key and not storage_up["flaky"]:
                raise EndpointConnectionError(endpoint_url="https://s3.example")
            from io import BytesIO

            return {"Body": BytesIO(b"object keyword")}

    class Storage:
        bucket_name = "notes"
        s3_client = Client()

        def __init__(self, *args, **kwargs):
            pass

    monkeypatch.setattr(s3_module, "S3Service", Storage)

    def search():
        return authenticated_client.get("/api/html_notes/search", params={"q": "object keyword", "scope": "all"})

    response = search()
    assert response.status_code == 200
    assert response.json()["index_status"] == "building"
    assert response.json()["indexed_remaining"] == 1
    assert [r["task_id"] for r in response.json()["results"]] == ["stored-object"]
    storage_up["flaky"] = True
    response = search()
    assert response.json()["index_status"] == "ready"
    assert sorted(r["task_id"] for r in response.json()["results"]) == ["flaky-object", "stored-object"]


def test_shared_media_writes_refresh_search_projection(authenticated_client, created_test_user, monkeypatch, tmp_path):
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import TaskJob
    from app.notes import note_helpers, search_index, share_helpers, share_routes

    username = created_test_user
    task_id = "shared-search-import"
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                clerk_user_id=f"clerk_{username}",
                type="shared_note",
                status="completed",
                shared_source_task_id="shared-search-source",
            )
        )
        session.commit()
    for module in (note_helpers, share_helpers):
        monkeypatch.setattr(module, "_use_object_storage", lambda: False)
        monkeypatch.setattr(module, "resolve_user_task_folder", lambda *args: str(tmp_path))
    monkeypatch.setattr(share_helpers, "get_user_tasks_dir", lambda *args: str(tmp_path))
    share_helpers.save_imported_note(username, task_id, "imported.md", "# Imported\n\nUpload a placeholder.")
    search_index.mark_ready(username)

    def search(q):
        return authenticated_client.get("/api/html_notes/search", params={"q": q, "scope": "all"}).json()["results"]

    assert [r["task_id"] for r in search("placeholder")] == [task_id]
    rebuilt = {"text": "# Imported\n\nRestored rebuild citation."}
    monkeypatch.setattr(
        share_routes,
        "rebuild_shared_media_references",
        lambda *args, **kwargs: (rebuilt["text"], {"citations": 1, "media": 0}),
    )
    assert authenticated_client.post(f"/api/html_notes/task/{task_id}/shared-media/rebuild").status_code == 200
    assert search("placeholder") == []
    assert [r["task_id"] for r in search("rebuild citation")] == [task_id]

    rebuilt["text"] = "# Imported\n\nAttached pdf citation."
    monkeypatch.setattr(share_routes, "attach_shared_pdf_file", lambda *args: ("hash", "hash.pdf", {}))
    response = authenticated_client.post(
        f"/api/html_notes/task/{task_id}/shared-media/pdf",
        json={"s3_key": f"users/{username}/tasks/{task_id}/source.pdf", "original_name": "source.pdf"},
    )
    assert response.status_code == 200
    assert search("rebuild citation") == []
    assert [r["task_id"] for r in search("attached pdf")] == [task_id]
    with Session(engine) as session:
        session.delete(session.get(TaskJob, task_id))
        session.commit()


def test_admin_user_deletion_removes_search_projection():
    from uuid import uuid4

    from sqlalchemy import text
    from sqlmodel import Session

    from app.auth.service import delete_user
    from app.core.db import engine
    from app.core.db_models import AuthUser
    from app.notes import search_index

    username = f"deleted_{uuid4().hex[:8]}"
    with Session(engine) as session:
        session.add(AuthUser(clerk_user_id=f"clerk_{username}", username=username, role="user"))
        session.commit()
    search_index.upsert_note(username, "private-task", "note.md", "retained private text")
    search_index.mark_ready(username)
    search_index.upsert_note("kept-owner", "kept-task", "note.md", "kept text")

    assert delete_user(username) is True
    with engine.begin() as connection:
        for table in ("note_search_documents", "note_search_states"):
            count = connection.execute(
                text(f"SELECT COUNT(*) FROM {table} WHERE username=:username"), {"username": username}
            ).scalar()
            assert count == 0
        assert (
            connection.execute(text("SELECT COUNT(*) FROM note_search_documents WHERE username='kept-owner'")).scalar()
            == 1
        )


def test_scoped_search_waits_while_its_anchor_note_is_temporarily_unreadable(
    authenticated_client, created_test_user, monkeypatch
):
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    _reset_index_state(created_test_user)
    listing = Mock(return_value=[NoteItem(task_id="anchor-transient", file_name="note.md", mtime=0, size=10)])
    monkeypatch.setattr(routes, "list_user_notes", listing)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)

    def unavailable(*args):
        raise OSError("storage unavailable")

    monkeypatch.setattr(note_helpers, "_read_file_content", unavailable)
    response = authenticated_client.get(
        "/api/html_notes/search", params={"q": "keyword", "scope": "file", "task_id": "anchor-transient"}
    )

    assert response.status_code == 200
    assert response.json() == {"results": [], "has_more": False, "index_status": "building", "indexed_remaining": 1}


def test_html_rewrite_of_a_tombstoned_note_marks_it_for_repair():
    from sqlalchemy import text

    from app.core.db import engine
    from app.notes import search_index

    search_index.begin_update("tomb-owner", "tomb-task", "note.md")
    search_index.mark_unreadable("tomb-owner", "tomb-task")
    search_index.begin_update("tomb-owner", "tomb-task", "note.html")

    with engine.begin() as connection:
        dirty = connection.execute(
            text("SELECT dirty FROM note_search_documents WHERE username='tomb-owner' AND task_id='tomb-task'")
        ).scalar_one()
    assert dirty is True


def test_backfill_tombstones_a_note_that_keeps_failing_past_the_retry_window(
    authenticated_client, created_test_user, monkeypatch
):
    from app.notes import note_helpers, routes, search_backfill
    from app.notes.note_helpers import NoteItem

    _reset_index_state(created_test_user)
    monkeypatch.setattr(
        routes,
        "list_user_notes",
        Mock(
            return_value=[
                NoteItem(task_id="window-failing", file_name="note.md", mtime=0, size=10),
                NoteItem(task_id="window-stored", file_name="note.md", mtime=0, size=10),
            ]
        ),
    )
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)

    def read(username, task_id, file_name):
        if task_id == "window-failing":
            raise OSError("storage unavailable")
        return "window keyword"

    monkeypatch.setattr(note_helpers, "_read_file_content", read)
    clock = {"now": 1_000_000}
    monkeypatch.setattr(search_backfill, "_now", lambda: clock["now"])

    def search():
        return authenticated_client.get("/api/html_notes/search", params={"q": "window keyword", "scope": "all"})

    assert search().json()["index_status"] == "building"
    clock["now"] += search_backfill.BACKFILL_RETRY_WINDOW_SECONDS - 1
    assert search().json()["index_status"] == "building"
    clock["now"] += 1
    response = search().json()
    assert response["index_status"] == "ready"
    assert [r["task_id"] for r in response["results"]] == ["window-stored"]


def test_object_storage_access_denied_is_retried_before_tombstoning(
    authenticated_client, created_test_user, monkeypatch
):
    from io import BytesIO

    from botocore.exceptions import ClientError

    import app.shared.s3_service as s3_module
    from app.notes import note_helpers, routes
    from app.notes.note_helpers import NoteItem

    _reset_index_state(created_test_user)
    monkeypatch.setattr(
        routes,
        "list_user_notes",
        Mock(return_value=[NoteItem(task_id="denied-object", file_name="note.md", mtime=0, size=10)]),
    )
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "_read_file_content", lambda *args: None)
    access = {"granted": False}

    class Client:
        def get_object(self, Bucket, Key):
            if not access["granted"]:
                raise ClientError({"Error": {"Code": "AccessDenied"}}, "GetObject")
            return {"Body": BytesIO(b"denied keyword")}

    class Storage:
        bucket_name = "notes"
        s3_client = Client()

        def __init__(self, *args, **kwargs):
            pass

    monkeypatch.setattr(s3_module, "S3Service", Storage)

    def search():
        return authenticated_client.get("/api/html_notes/search", params={"q": "denied keyword", "scope": "all"})

    assert search().json()["index_status"] == "building"
    access["granted"] = True
    response = search().json()
    assert response["index_status"] == "ready"
    assert [r["task_id"] for r in response["results"]] == ["denied-object"]
