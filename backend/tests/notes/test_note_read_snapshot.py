"""The editor, rename, agent edits and shared media read one note snapshot under the note lock."""

import shutil
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.notes import note_store
from app.notes.edit_operations import ApplyEdit
from app.notes.note_helpers import SaveNoteRequest
from app.persistence.locking import NamedLockTimeout
from app.shared import storage_utils
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
ORIGINAL = "# Title\n\nkept body\n"
LOCK_BUSY = "Another save is in progress for this note; retry shortly"


@pytest.fixture
def folder(monkeypatch):
    monkeypatch.setattr(storage_utils, "use_object_storage", lambda: False)
    path = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    path.mkdir()
    yield path
    shutil.rmtree(path)


def _save_in_thread(task_id: str, content: str, expected_version: int, errors: list[BaseException]) -> Thread:
    def run() -> None:
        try:
            note_store.save_note(OWNER.username, task_id, content, source="edit", expected_version=expected_version)
        except BaseException as exc:
            errors.append(exc)

    thread = Thread(target=run)
    thread.start()
    return thread


def test_get_returns_the_body_and_version_of_one_save(unified_authenticated_client, folder, monkeypatch):
    note_store.save_note(OWNER.username, folder.name, ORIGINAL, source="import")
    real_read = note_store._read_note_content
    errors: list[BaseException] = []
    threads: list[Thread] = []

    def read_then_save(username, task_id, file_name):
        content = real_read(username, task_id, file_name)
        if not threads:
            # Another tab saves while this GET holds the read lock; the save waits for it.
            threads.append(_save_in_thread(task_id, "# Title\n\nnewer body\n", 1, errors))
        return content

    monkeypatch.setattr(note_store, "_read_note_content", read_then_save)

    response = unified_authenticated_client.get(f"/api/html_notes/task/{folder.name}/content")

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["content"], body["version"]) == (ORIGINAL, 1)
    assert threads
    threads[0].join()
    assert not errors
    conflict = unified_authenticated_client.put(
        f"/api/html_notes/task/{folder.name}/note",
        json={"content": "# Title\n\nedited from stale page\n", "version": body["version"]},
    )
    assert conflict.status_code == 409
    assert conflict.headers["X-Server-Version"] == "2"
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Title\n\nnewer body\n"
    assert (folder / ".note_version").read_text(encoding="utf-8") == "2"


def test_get_keeps_html_only_notes_not_found(unified_authenticated_client, folder):
    (folder / "note.html").write_text("<html><body>old note</body></html>", encoding="utf-8")

    response = unified_authenticated_client.get(f"/api/html_notes/task/{folder.name}/content")

    assert response.status_code == 404


def test_get_returns_503_when_the_note_lock_times_out(unified_authenticated_client, folder, monkeypatch):
    note_store.save_note(OWNER.username, folder.name, ORIGINAL, source="import")

    def busy(*_args, **_kwargs):
        raise NamedLockTimeout("note")

    monkeypatch.setattr(note_store, "named_lock", busy)

    response = unified_authenticated_client.get(f"/api/html_notes/task/{folder.name}/content")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"
    assert response.json()["detail"] == LOCK_BUSY


def test_rename_keeps_html_only_notes_not_found(unified_authenticated_client, folder):
    (folder / "note.html").write_text("<html><body>old note</body></html>", encoding="utf-8")

    response = unified_authenticated_client.patch(
        f"/api/html_notes/task/{folder.name}/title", json={"new_title": "New Title"}
    )

    assert response.status_code == 404


def test_rename_rejects_a_save_between_the_read_and_the_write(unified_authenticated_client, folder, monkeypatch):
    (folder / "note.md").write_text("# Old Title\n\nBody\n", encoding="utf-8")
    (folder / ".note_version").write_text("3", encoding="utf-8")
    real_read = note_store.read_current_note

    def read_then_save(username, task_id):
        current = real_read(username, task_id)
        note_store.save_note(
            username, task_id, "# Saved\n\nnewer body\n", source="edit", expected_version=current.version
        )
        return current

    monkeypatch.setattr(note_store, "read_current_note", read_then_save)

    response = unified_authenticated_client.patch(
        f"/api/html_notes/task/{folder.name}/title", json={"new_title": "New Title"}
    )

    assert response.status_code == 409
    assert response.headers["X-Server-Version"] == "4"
    assert response.json()["detail"] == "Note changed during rename; retry"
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Saved\n\nnewer body\n"
    assert (folder / ".note_version").read_text(encoding="utf-8") == "4"


def test_generate_save_attaches_acceptance_and_keeps_before_replace_content(
    unified_authenticated_client, folder, monkeypatch
):
    note_store.save_note(OWNER.username, folder.name, ORIGINAL, source="import")
    report = {"passed": True, "issues": [], "issue_count": 0, "metrics": {}}
    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", lambda *args, **kwargs: report)

    response = unified_authenticated_client.put(
        f"/api/html_notes/task/{folder.name}/note",
        json={
            "content": "# Generated\n\nbody\n",
            "version": 1,
            "source": "generate",
            "before_replace_content": "draft before generation",
        },
    )

    assert response.status_code == 200, response.text
    assert response.json()["version"] == 2
    workspace = workspace_for_task_folder(str(folder))
    store = get_artifact_store()
    head = store.head(workspace, "note.final", "note")
    assert head is not None and head.producer == "user:generate"
    assert head.validation_report["acceptance"] == report
    versions = [
        note_store.read_snapshot(OWNER.username, folder.name, snapshot.id)
        for snapshot in note_store.list_snapshots(OWNER.username, folder.name)
    ]
    assert any(version is not None and version.content == "draft before generation" for version in versions)


def test_before_replace_content_accepts_generate():
    request = SaveNoteRequest(content="x", version=1, source="generate", before_replace_content="y")
    assert request.source == "generate"
    edit = ApplyEdit(task_id="task", content="x", base_version=1, source="generate", before_replace_content="y")
    assert edit.source == "generate"


def test_before_replace_content_rejects_edit():
    with pytest.raises(ValueError, match="requires source='replace' or 'generate'"):
        SaveNoteRequest(content="x", version=1, source="edit", before_replace_content="y")
    with pytest.raises(ValueError, match="requires source='replace' or 'generate'"):
        ApplyEdit(task_id="task", content="x", base_version=1, source="edit", before_replace_content="y")
