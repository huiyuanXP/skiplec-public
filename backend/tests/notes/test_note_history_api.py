"""Version history API: list snapshots, read one version and restore it with ownership checks."""

from __future__ import annotations

import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock
from urllib.parse import quote

import pytest
from botocore.exceptions import ClientError
from fastapi import Request
from fastapi.testclient import TestClient

from app.auth.dependencies import CurrentUser, get_current_user
from app.main import app
from app.notes import note_helpers, note_store, search_index

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


class Harness:
    def __init__(self, client: TestClient, alice: str, bob: str):
        self.client = client
        self.alice = alice
        self.bob = bob

    def get(self, user: str, path: str):
        return self.client.get(f"/api/html_notes{path}", headers={"x-test-user": user})

    def post(self, user: str, path: str, body=None):
        return self.client.post(f"/api/html_notes{path}", headers={"x-test-user": user}, json=body)

    def put(self, user: str, path: str, body=None):
        return self.client.put(f"/api/html_notes{path}", headers={"x-test-user": user}, json=body)


@pytest.fixture
def harness(monkeypatch, tmp_path):
    alice = f"alice-{uuid.uuid4().hex[:8]}"
    bob = f"bob-{uuid.uuid4().hex[:8]}"

    def fake_current_user(request: Request) -> CurrentUser:
        username = request.headers["x-test-user"]
        return CurrentUser(clerk_user_id=f"clerk_{username}", username=username, role="user")

    monkeypatch.setitem(app.dependency_overrides, get_current_user, fake_current_user)
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    monkeypatch.setattr(
        note_helpers,
        "resolve_user_task_folder",
        lambda username, task_id: str(tmp_path / username / task_id),
    )
    search_index.mark_ready(alice)
    search_index.mark_ready(bob)
    yield Harness(TestClient(app), alice, bob)
    search_index.delete_user(alice)
    search_index.delete_user(bob)


def _seed(alice: str, content: str, *, source: str = "import", now: datetime = NOW) -> None:
    note_store.save_note(alice, "task-1", content, source=source, now=now, file_name="note.md")


def _versions(harness: Harness, user: str, task_id: str = "task-1"):
    response = harness.get(user, f"/task/{task_id}/history")
    assert response.status_code == 200, response.text
    return response.json()["versions"]


# --- listing and reading ----------------------------------------------------------------


def test_lists_versions_newest_first_with_metadata_and_reads_one(harness):
    _seed(harness.alice, "# First\n\nbiology", now=NOW)
    note_store.save_note(
        harness.alice, "task-1", "# Second\n\nchemistry", source="edit", now=NOW + timedelta(seconds=10)
    )

    versions = _versions(harness, harness.alice)

    assert [v["source"] for v in versions] == ["import"]
    assert versions[0]["note_file"] == "note.md"
    assert versions[0]["size"] == len(b"# First\n\nbiology")
    assert versions[0]["created_at"].endswith("Z")

    detail = harness.get(harness.alice, f"/task/task-1/history/{quote(versions[0]['id'])}")
    assert detail.status_code == 200, detail.text
    payload = detail.json()
    assert payload["id"] == versions[0]["id"]
    assert payload["content"] == "# First\n\nbiology"


def test_history_only_exposes_published_bodies(harness, tmp_path):
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
    from app.notes import note_history

    _seed(harness.alice, "# Original")
    folder = str(tmp_path / harness.alice / "task-1")
    store = get_artifact_store()
    key = (workspace_for_task_folder(folder), "note.final", "note")
    original = store.head(*key)
    candidates = [
        store.put_text(*key, status, status=status, created_at=NOW + timedelta(seconds=index))
        for index, status in enumerate(("staged", "rejected"), start=1)
    ]
    _seed(harness.alice, "# Latest", source="replace", now=NOW + timedelta(seconds=5))

    assert [item["id"] for item in _versions(harness, harness.alice)] == [original.id]
    assert note_history.list_versions(folder, current_file="note.md", limit=1)[0].id == original.id
    assert note_history.list_versions(folder, current_file="note.md", limit=1, offset=1) == []
    for candidate in candidates:
        path = f"/task/task-1/history/{candidate.id}"
        assert harness.get(harness.alice, path).status_code == 404
        assert harness.post(harness.alice, f"{path}/restore", {}).status_code == 404
        assert note_history.text_at(folder, current_file="note.md", when=candidate.created_at) == "# Original"
    assert [item.status for item in store.history(*key)] == ["superseded", "staged", "rejected", "accepted"]


def test_text_at_uses_an_unchanged_current_file_even_without_history(harness, tmp_path):
    path = tmp_path / harness.alice / "task-1" / "lecture.md"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"# Original\r\n")
    linked = datetime.fromtimestamp(path.stat().st_mtime, UTC) + timedelta(seconds=1)

    assert note_store.text_at(harness.alice, "task-1", linked) == "# Original\r\n"
    assert note_store.text_at(harness.alice, "task-1", linked - timedelta(seconds=2)) is None


def _mock_modified_times(monkeypatch, *, current: float, version: float):
    def metadata(path, *, strict=False):
        return {"modified_at": current if path.endswith("/note.md") else version}

    monkeypatch.setattr(note_store.UniversalFileHandler, "get_file_info", metadata)


def test_text_at_uses_the_previous_edit_when_the_current_file_changed_in_the_link_second(harness, monkeypatch):
    _seed(harness.alice, "# Original", source="edit", now=NOW - timedelta(seconds=1))
    _seed(harness.alice, "# Latest", source="replace", now=NOW + timedelta(milliseconds=900))
    _mock_modified_times(monkeypatch, current=NOW.timestamp(), version=NOW.timestamp() - 1)

    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(milliseconds=100)) == "# Original"
    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(seconds=1)) == "# Latest"


def test_text_at_uses_an_immutable_version_even_if_its_content_file_was_copied_later(harness, monkeypatch):
    _seed(harness.alice, "# Original")
    _seed(harness.alice, "# Latest", source="replace", now=NOW + timedelta(seconds=10))
    _mock_modified_times(monkeypatch, current=NOW.timestamp() + 10, version=NOW.timestamp() + 10)

    assert note_store.text_at(harness.alice, "task-1", NOW) == "# Original"


def test_text_at_rejects_a_version_amended_after_linking_even_with_an_older_snapshot(harness, monkeypatch):
    now = datetime.now(UTC)
    _seed(harness.alice, "# Earlier", now=now - timedelta(minutes=1))
    _seed(harness.alice, "# Original", source="edit", now=now - timedelta(seconds=20))
    _seed(harness.alice, "# Amended", source="edit", now=now)
    _seed(harness.alice, "# Latest", source="replace", now=now + timedelta(seconds=5))

    assert [version["source"] for version in _versions(harness, harness.alice)] == ["edit", "import"]
    monkeypatch.setattr(note_store.settings, "NOTE_EDIT_COALESCE_SECONDS", 300)
    assert note_store.text_at(harness.alice, "task-1", now - timedelta(seconds=10)) is None


@pytest.mark.parametrize("failure", ["current", "version"])
def test_text_at_propagates_metadata_read_errors(harness, monkeypatch, failure):
    from app.shared.path_helper import StorageReadError, UniversalFileHandler

    _seed(harness.alice, "# First", source="edit")
    get_info = UniversalFileHandler.get_file_info

    def read_info(path, *, strict=False):
        if path.endswith("/note.md") == (failure == "current"):
            assert strict
            raise StorageReadError("timed out")
        return get_info(path, strict=strict)

    monkeypatch.setattr(UniversalFileHandler, "get_file_info", read_info)
    with pytest.raises(StorageReadError):
        note_store.text_at(harness.alice, "task-1", NOW)


@pytest.mark.parametrize("failure", ["list", "read"])
def test_text_at_retries_unmigrated_history_after_a_storage_failure(harness, tmp_path, monkeypatch, failure):
    from app.shared.path_helper import StorageReadError, UniversalFileHandler

    folder = tmp_path / harness.alice / "task-1"
    history = folder / "note_history"
    history.mkdir(parents=True)
    (folder / "note.md").write_text("# Latest", encoding="utf-8")
    snapshot = history / "20260101T000000Z-note.md"
    snapshot.write_text("# Original", encoding="utf-8")

    with monkeypatch.context() as patch:
        if failure == "list":
            patch.setattr(UniversalFileHandler, "list_tree", MagicMock(side_effect=TimeoutError()))
        else:
            patch.setattr(UniversalFileHandler, "read_bytes", MagicMock(side_effect=StorageReadError("timeout")))
        with pytest.raises(StorageReadError):
            note_store.text_at(harness.alice, "task-1", NOW)
    assert snapshot.exists()
    assert note_store.text_at(harness.alice, "task-1", NOW) == "# Original"


def test_text_at_returns_the_latest_version_at_or_before_the_moment(harness):
    _seed(harness.alice, "# v1\n\nfirst", now=NOW)
    note_store.save_note(
        harness.alice, "task-1", "# v2\n\nsecond", source="replace", now=NOW + timedelta(seconds=10)
    )
    note_store.save_note(
        harness.alice, "task-1", "# v3\n\nthird", source="replace", now=NOW + timedelta(seconds=20)
    )

    assert note_store.text_at(harness.alice, "task-1", NOW) == "# v1\n\nfirst"
    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(seconds=10)) == "# v2\n\nsecond"
    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(seconds=15)) == "# v2\n\nsecond"
    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(seconds=25)) == "# v3\n\nthird"
    assert note_store.text_at(harness.alice, "task-1", NOW - timedelta(seconds=1)) is None


def test_text_at_raises_when_the_stored_version_cannot_be_read(harness, monkeypatch):
    from app.shared.path_helper import StorageReadError, UniversalFileHandler

    _seed(harness.alice, "# v1", now=NOW)

    def unreadable(path, *, local_first=False, strict=False):
        if strict:
            raise StorageReadError("timed out")
        return None

    monkeypatch.setattr(UniversalFileHandler, "read_bytes", staticmethod(unreadable))
    with pytest.raises(StorageReadError):
        note_store.text_at(harness.alice, "task-1", NOW)


def test_text_at_skips_versions_of_another_note_format(harness):
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    _seed(harness.alice, "# Markdown v1", now=NOW)
    folder = note_store.note_helpers.resolve_user_task_folder(harness.alice, "task-1")
    workspace = workspace_for_task_folder(folder)
    get_artifact_store().put_text(
        workspace,
        "note.final",
        "note",
        "<h1>HTML</h1>",
        status="superseded",
        producer="user:replace",
        validation_report={"file_name": "note.html"},
        created_at=NOW + timedelta(seconds=10),
    )

    assert note_store.text_at(harness.alice, "task-1", NOW + timedelta(seconds=15)) == "# Markdown v1"


def test_chat_history_only_claims_published_filenames(harness, tmp_path, monkeypatch):
    from app.document_parsing import unfinished_folders
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
    from app.notes import chat_identity

    folder = tmp_path / harness.alice / "task-1"
    workspace = workspace_for_task_folder(str(folder))
    monkeypatch.setattr(chat_identity, "task_storage_prefixes", lambda _: [workspace.removesuffix("task-1")])
    monkeypatch.setattr(chat_identity, "paper_document_ids", lambda _: set())
    monkeypatch.setattr(unfinished_folders, "task_folder_inventory", lambda *args, **kwargs: {})
    store = get_artifact_store()
    for status in ("superseded", "staged", "rejected", "accepted"):
        store.put_text(
            workspace, "note.final", "note", status, status=status, validation_report={"file_name": f"{status}.md"}
        )
    aliases = chat_identity.chat_note_ids(harness.alice, f"clerk_{harness.alice}")
    assert aliases == {"task-1-accepted.md": "task-1", "task-1-superseded.md": "task-1"}


def test_legacy_enrichment_backup_is_visible_in_the_list(harness, tmp_path):
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    _seed(harness.alice, "# Current", now=NOW)
    history_dir = tmp_path / harness.alice / "task-1" / "note_history"
    history_dir.mkdir(parents=True, exist_ok=True)
    (history_dir / "20260101T000000Z-note.md").write_text("# Legacy backup", encoding="utf-8")
    workspace = workspace_for_task_folder(str(history_dir.parent))
    get_artifact_store().put_text(workspace, "note.final", "note", "# Legacy backup", status="rejected")

    versions = _versions(harness, harness.alice)

    legacy = next(v for v in versions if v["source"] == "enrichment")
    detail = harness.get(harness.alice, f"/task/task-1/history/{quote(legacy['id'])}")
    assert detail.json()["content"] == "# Legacy backup"
    assert not history_dir.exists()


def test_history_requires_authentication(client):
    assert client.get("/api/html_notes/task/task-1/history").status_code == 401
    assert client.get("/api/html_notes/task/task-1/history/20260101T000000Z~edit~note.md").status_code == 401
    assert client.post("/api/html_notes/task/task-1/history/20260101T000000Z~edit~note.md/restore").status_code == 401


# --- ownership and missing resources ----------------------------------------------------


def test_another_user_cannot_list_read_or_restore_versions(harness):
    _seed(harness.alice, "# Secret\n\nbiology")
    note_store.save_note(
        harness.alice, "task-1", "# Updated\n\nchemistry", source="edit", now=NOW + timedelta(seconds=1)
    )
    version_id = _versions(harness, harness.alice)[0]["id"]

    assert harness.get(harness.bob, "/task/task-1/history").status_code == 404
    assert harness.get(harness.bob, f"/task/task-1/history/{quote(version_id)}").status_code == 404
    assert harness.post(harness.bob, f"/task/task-1/history/{quote(version_id)}/restore", {}).status_code == 404
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# Updated\n\nchemistry"


def test_missing_note_and_missing_version_return_404(harness):
    assert harness.get(harness.alice, "/task/no-such-task/history").status_code == 404
    _seed(harness.alice, "# Current")
    assert harness.get(harness.alice, "/task/task-1/history/20260101T000000Z~edit~note.md").status_code == 404
    assert (
        harness.post(harness.alice, "/task/task-1/history/20260101T000000Z~edit~note.md/restore", {}).status_code
        == 404
    )


def test_invalid_version_id_is_rejected(harness):
    _seed(harness.alice, "# Current")
    version_id = "20260101T000000Z~edit~..%2Fnote.md"
    response = harness.get(harness.alice, f"/task/task-1/history/{version_id}")
    assert response.status_code in (400, 404)
    assert "content" not in response.text


@pytest.mark.parametrize("task_id", ["..%2Fetc", "bad%2Ftask", "bad%5Ctask", "%2E"])
def test_invalid_task_id_is_rejected(harness, task_id):
    response = harness.get(harness.alice, f"/task/{task_id}/history")
    assert response.status_code in (400, 404, 405)


def test_dot_task_id_is_rejected_by_the_store(harness):
    with pytest.raises(ValueError):
        note_store.save_note(harness.alice, ".", "# nope", source="edit")


# --- restore ----------------------------------------------------------------------------


def test_html_note_history_lists_reads_and_restores_the_html_file(harness):
    note_store.save_note(
        harness.alice, "task-1", "<h1>First HTML</h1>", source="import", file_name="note.html", now=NOW
    )
    note_store.save_note(
        harness.alice,
        "task-1",
        "<h1>Second HTML</h1>",
        source="edit",
        file_name="note.html",
        now=NOW + timedelta(seconds=1),
    )
    versions = _versions(harness, harness.alice)
    assert versions[0]["note_file"] == "note.html"
    assert versions[0]["source"] == "import"

    response = harness.post(harness.alice, f"/task/task-1/history/{quote(versions[0]['id'])}/restore", {})
    assert response.status_code == 200, response.text
    assert response.json()["content"] == "<h1>First HTML</h1>"
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.html") == "<h1>First HTML</h1>"
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") is None
    assert _versions(harness, harness.alice)[0]["note_file"] == "note.html"


def test_restore_snapshots_current_text_and_returns_the_restored_version(harness):
    _seed(harness.alice, "# v1\n\nfirst body", now=NOW)
    note_store.save_note(
        harness.alice, "task-1", "# v2\n\nsecond body", source="edit", now=NOW + timedelta(seconds=1)
    )
    note_store.save_note(
        harness.alice, "task-1", "# v3\n\nthird body", source="replace", now=NOW + timedelta(seconds=2)
    )
    first = next(
        v
        for v in _versions(harness, harness.alice)
        if harness.get(harness.alice, f"/task/task-1/history/{quote(v['id'])}").json()["content"]
        == "# v1\n\nfirst body"
    )

    response = harness.post(harness.alice, f"/task/task-1/history/{quote(first['id'])}/restore", {"version": 3})

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["success"] is True
    assert payload["version"] == 4
    assert payload["content"] == "# v1\n\nfirst body"
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v1\n\nfirst body"
    assert note_helpers._get_note_version(harness.alice, "task-1") == 4
    newest = _versions(harness, harness.alice)[0]
    assert newest["source"] == "replace"
    current_snapshot = harness.get(harness.alice, f"/task/task-1/history/{quote(newest['id'])}").json()
    assert current_snapshot["content"] == "# v3\n\nthird body"


def test_restore_rejects_a_version_with_a_different_note_format(harness):
    _seed(harness.alice, "# Current markdown", now=NOW)
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    workspace = workspace_for_task_folder(str(note_store.note_helpers.resolve_user_task_folder(harness.alice, "task-1")))
    html = get_artifact_store().put_text(
        workspace,
        "note.final",
        "note",
        "<h1>Old HTML</h1>",
        status="superseded",
        producer="user:import",
        validation_report={"file_name": "note.html"},
        created_at=NOW,
    )
    html_version_id = html.id

    assert all(version["note_file"] == "note.md" for version in _versions(harness, harness.alice))
    detail = harness.get(harness.alice, f"/task/task-1/history/{quote(html_version_id)}")
    assert detail.status_code == 200
    assert detail.json()["content"] == "<h1>Old HTML</h1>"

    response = harness.post(
        harness.alice, f"/task/task-1/history/{quote(html_version_id)}/restore", {"version": 1}
    )

    assert response.status_code == 400
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# Current markdown"
    assert note_helpers._get_note_version(harness.alice, "task-1") == 1


def test_restore_conflict_returns_409_with_server_version_and_changes_nothing(harness):
    _seed(harness.alice, "# v1", now=NOW)
    note_store.save_note(harness.alice, "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    version_id = _versions(harness, harness.alice)[0]["id"]

    response = harness.post(harness.alice, f"/task/task-1/history/{quote(version_id)}/restore", {"version": 1})

    assert response.status_code == 409
    assert response.headers["X-Server-Version"] == "2"
    assert "conflict" in response.json()["detail"].lower()
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v2"
    assert note_helpers._get_note_version(harness.alice, "task-1") == 2


def test_restore_updates_the_search_projection(harness):
    _seed(harness.alice, "# Restored keyword\n\nunique-alpha", now=NOW)
    note_store.save_note(
        harness.alice,
        "task-1",
        "# Current keyword\n\nunique-beta",
        source="edit",
        now=NOW + timedelta(seconds=1),
    )
    version_id = _versions(harness, harness.alice)[0]["id"]

    restored = harness.post(harness.alice, f"/task/task-1/history/{quote(version_id)}/restore", {})
    assert restored.status_code == 200, restored.text

    def search(query: str):
        response = harness.get(harness.alice, f"/search?q={quote(query)}&scope=all")
        assert response.status_code == 200, response.text
        return [r["task_id"] for r in response.json()["results"]]

    assert search("unique-alpha") == ["task-1"]
    assert search("unique-beta") == []


def test_replace_save_keeps_the_previous_text_within_the_edit_throttle_and_restores(harness):
    _seed(harness.alice, "# v1\n\nfirst body", now=NOW)
    edited = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v2\n\nsecond body", "version": 1, "source": "edit"},
    )
    assert edited.status_code == 200, edited.text
    replaced = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v3\n\nthird body", "version": 2, "source": "replace"},
    )
    assert replaced.status_code == 200, replaced.text

    versions = _versions(harness, harness.alice)
    previous_version = next(version for version in versions if version["source"] == "edit")
    detail = harness.get(harness.alice, f"/task/task-1/history/{quote(previous_version['id'])}")
    assert detail.json()["content"] == "# v2\n\nsecond body"

    restored = harness.post(
        harness.alice, f"/task/task-1/history/{quote(previous_version['id'])}/restore", {"version": 3}
    )
    assert restored.status_code == 200, restored.text
    assert restored.json()["content"] == "# v2\n\nsecond body"
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v2\n\nsecond body"


def test_replace_save_keeps_the_server_body_within_the_edit_throttle_and_records_typed_content(harness):
    _seed(harness.alice, "# v1\n\nfirst body", now=NOW)
    note_store.save_note(
        harness.alice, "task-1", "# v2\n\nsecond body", source="edit", now=NOW + timedelta(seconds=10)
    )
    note_store.save_note(
        harness.alice, "task-1", "# v3\n\nthird body", source="edit", now=NOW + timedelta(seconds=20)
    )
    replaced = note_store.save_note(
        harness.alice,
        "task-1",
        "# v4\n\nfourth body",
        source="replace",
        expected_version=3,
        now=NOW + timedelta(seconds=30),
        before_replace_content="# typed unsaved\n",
    )
    assert replaced.version == 4

    versions = _versions(harness, harness.alice)
    contents = {}
    for version in versions:
        detail = harness.get(harness.alice, f"/task/task-1/history/{quote(version['id'])}")
        contents[detail.json()["content"]] = version["source"]
    assert contents == {
        "# typed unsaved\n": "replace",
        "# v3\n\nthird body": "edit",
        "# v1\n\nfirst body": "import",
    }
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v4\n\nfourth body"


def test_save_source_whitelists_edit_and_replace(harness):
    _seed(harness.alice, "# v1", now=NOW)
    rejected = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v2", "version": 1, "source": "enrichment"},
    )
    assert rejected.status_code == 422
    rejected_before = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v2", "version": 1, "before_replace_content": "# v1"},
    )
    assert rejected_before.status_code == 422
    accepted = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v2", "version": 1, "source": "replace"},
    )
    assert accepted.status_code == 200, accepted.text
    assert note_helpers._get_note_version(harness.alice, "task-1") == 2


def test_save_accepts_in_flight_digest_at_the_previous_version(harness):
    _seed(harness.alice, "# v1", now=NOW)
    stale = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# stale", "version": 1, "source": "edit"},
    )
    assert stale.status_code == 200, stale.text
    close_request = harness.put(
        harness.alice,
        "/task/task-1/note",
        {
            "content": "# latest",
            "version": 1,
            "source": "edit",
            "in_flight_sha256": hashlib.sha256(b"# stale").hexdigest(),
        },
    )
    assert close_request.status_code == 200, close_request.text
    assert close_request.json()["version"] == 3
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# latest"

    rejected = harness.put(
        harness.alice,
        "/task/task-1/note",
        {
            "content": "# overwrite",
            "version": 2,
            "source": "edit",
            "in_flight_sha256": hashlib.sha256(b"# something else").hexdigest(),
        },
    )
    assert rejected.status_code == 409
    assert rejected.headers["X-Server-Version"] == "3"
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# latest"


@pytest.mark.parametrize(
    "in_flight_sha256",
    ["", "A" * 64, "g" * 64, "a" * 63, "a" * 65, " " + "a" * 64],
)
def test_save_rejects_malformed_in_flight_digest(harness, in_flight_sha256):
    _seed(harness.alice, "# v1", now=NOW)
    response = harness.put(
        harness.alice,
        "/task/task-1/note",
        {"content": "# v2", "version": 1, "in_flight_sha256": in_flight_sha256},
    )
    assert response.status_code == 422
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v1"


def test_save_and_restore_lock_timeouts_return_503_with_retry_hint(harness, monkeypatch):
    from app.persistence.locking import NamedLockTimeout

    _seed(harness.alice, "# v1", now=NOW)
    note_store.save_note(harness.alice, "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    version_id = _versions(harness, harness.alice)[0]["id"]

    def busy(*args, **kwargs):
        raise NamedLockTimeout("note:alice:task-1")

    monkeypatch.setattr(note_store, "save_note", busy)
    save_response = harness.put(
        harness.alice, "/task/task-1/note", {"content": "# v3", "version": 2, "source": "replace"}
    )
    assert save_response.status_code == 503
    assert "retry" in save_response.json()["detail"].lower()
    assert save_response.headers["Retry-After"] == "1"

    monkeypatch.setattr(note_store, "restore_snapshot", busy)
    restore_response = harness.post(
        harness.alice, f"/task/task-1/history/{quote(version_id)}/restore", {"version": 2}
    )
    assert restore_response.status_code == 503
    assert "retry" in restore_response.json()["detail"].lower()
    assert restore_response.headers["Retry-After"] == "1"


def test_restore_unexpected_value_error_uses_the_unified_error_path(harness, monkeypatch):
    _seed(harness.alice, "# v1", now=NOW)
    note_store.save_note(harness.alice, "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    version_id = _versions(harness, harness.alice)[0]["id"]

    def bug(*args, **kwargs):
        raise ValueError("unexpected internal value error")

    monkeypatch.setattr(note_store, "restore_snapshot", bug)
    response = harness.post(
        harness.alice, f"/task/task-1/history/{quote(version_id)}/restore", {"version": 2}
    )

    assert response.status_code == 500
    assert "unexpected internal value error" not in response.json()["detail"]


def test_list_and_read_storage_outage_return_503(harness, monkeypatch):
    _seed(harness.alice, "# Current")
    note_store.save_note(harness.alice, "task-1", "# Next", source="edit", now=NOW + timedelta(seconds=1))

    def unavailable(*args, **kwargs):
        raise RuntimeError("storage down")

    monkeypatch.setattr(note_store, "list_snapshots", unavailable)
    assert harness.get(harness.alice, "/task/task-1/history").status_code == 503

    monkeypatch.setattr(note_store, "read_snapshot", unavailable)
    response = harness.get(harness.alice, "/task/task-1/history/20260101T000000Z~edit~note.md")
    assert response.status_code == 503


# --- storage failures -------------------------------------------------------------------


def test_history_list_reports_object_storage_listing_failure_as_503(harness, monkeypatch):
    s3 = MagicMock()
    s3.list_files_strict.side_effect = ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "S3Service", lambda: s3)

    response = harness.get(harness.alice, "/task/task-1/history")

    assert response.status_code == 503


def test_history_list_uses_note_metadata_without_reading_the_body(harness, monkeypatch):
    s3 = MagicMock()
    s3.list_files_strict.return_value = [
        {"name": f"users/{harness.alice}/tasks/task-1/note.md", "size": 4, "last_modified": NOW}
    ]
    s3.s3_client.get_object.side_effect = AssertionError("history listing must not read the note body")
    s3.s3_client.head_object.side_effect = AssertionError("listing metadata proves the note exists")
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "S3Service", lambda: s3)
    monkeypatch.setattr(note_store.UniversalFileHandler, "list_tree", staticmethod(lambda *_: []))
    monkeypatch.setattr(note_store.UniversalFileHandler, "list_file_stats", staticmethod(lambda *_: []))

    response = harness.get(harness.alice, "/task/task-1/history")

    assert response.status_code == 200
    assert response.json() == {"versions": [], "has_more": False, "next_offset": None}
    s3.s3_client.get_object.assert_not_called()


def test_history_storage_read_error_is_not_reported_as_missing(harness, monkeypatch):
    _seed(harness.alice, "# v1", now=NOW)
    note_store.save_note(harness.alice, "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    version_id = _versions(harness, harness.alice)[0]["id"]

    def unavailable(*args, **kwargs):
        raise RuntimeError("s3 down")

    monkeypatch.setattr(note_store.UniversalFileHandler, "read_file", staticmethod(unavailable))
    response = harness.get(harness.alice, f"/task/task-1/history/{quote(version_id)}")

    assert response.status_code == 503


def test_restore_storage_failure_returns_500_without_changing_the_note(harness, monkeypatch):
    _seed(harness.alice, "# v1", now=NOW)
    note_store.save_note(harness.alice, "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    version_id = _versions(harness, harness.alice)[0]["id"]

    def unavailable(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(note_store, "restore_snapshot", unavailable)
    response = harness.post(harness.alice, f"/task/task-1/history/{quote(version_id)}/restore", {})

    assert response.status_code == 500
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v2"


def test_rewind_projects_the_first_version_to_file_version_and_note_endpoint(harness, monkeypatch):
    import os
    import shutil

    from app.shared.path_helper import get_app_dir

    def data_root_task_folder(username, task_id):
        return os.path.join(get_app_dir(""), "users", username, "tasks", task_id)

    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", data_root_task_folder)
    os.makedirs(data_root_task_folder(harness.alice, "task-1"), exist_ok=True)
    try:
        _run_rewind_projection_test(harness)
    finally:
        shutil.rmtree(get_app_dir(f"users/{harness.alice}"), ignore_errors=True)


def _run_rewind_projection_test(harness):
    from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder

    _seed(harness.alice, "# v1\n\nfirst body", now=NOW)
    note_store.save_note(
        harness.alice, "task-1", "# v2\n\nsecond body", source="edit", now=NOW + timedelta(seconds=1)
    )
    note_store.save_note(
        harness.alice, "task-1", "# v3\n\nthird body", source="replace", now=NOW + timedelta(seconds=2)
    )
    folder = note_store.note_helpers.resolve_user_task_folder(harness.alice, "task-1")
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()
    first = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "note.final" and record.version_after == 1
    )

    response = harness.client.post(
        f"/api/checkpoints/{first.id}/rewind",
        headers={"x-test-user": harness.alice},
        json={"workspace": workspace},
    )
    assert response.status_code == 200, response.text
    assert response.json()["changes"][0]["target_version"] == 1

    content = harness.get(harness.alice, "/task/task-1/note")
    assert content.status_code == 200, content.text
    assert content.json()["content"] == "# v1\n\nfirst body"
    assert content.json()["version"] == 4
    assert note_helpers._read_file_content(harness.alice, "task-1", "note.md") == "# v1\n\nfirst body"

    repeated = harness.client.post(
        f"/api/checkpoints/{first.id}/rewind",
        headers={"x-test-user": harness.alice},
        json={"workspace": workspace},
    )
    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["conflicts"] == []
    assert harness.get(harness.alice, "/task/task-1/note").json()["content"] == "# v1\n\nfirst body"
    assert note_helpers._get_note_version(harness.alice, "task-1") == 4


def test_history_listing_supports_limit_and_offset(harness):
    _seed(harness.alice, "# v1", now=NOW)
    for index in range(2, 6):
        note_store.save_note(
            harness.alice,
            "task-1",
            f"# v{index}",
            source="enrichment",
            now=NOW + timedelta(seconds=index),
        )

    first_page = harness.get(harness.alice, "/task/task-1/history?limit=2&offset=0")
    second_page = harness.get(harness.alice, "/task/task-1/history?limit=2&offset=2")
    assert first_page.status_code == 200 and second_page.status_code == 200
    first_payload = first_page.json()
    second_payload = second_page.json()
    assert [v["source"] for v in first_payload["versions"]] == ["enrichment", "enrichment"]
    assert first_payload["has_more"] is True and first_payload["next_offset"] == 2
    assert len(second_payload["versions"]) == 2
    assert second_payload["has_more"] is False and second_payload["next_offset"] is None
    assert second_payload["versions"][0]["id"] != first_payload["versions"][0]["id"]
    assert len(note_store.list_snapshots(harness.alice, "task-1", limit=2, offset=1)) == 2
