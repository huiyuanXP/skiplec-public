"""Note previews, versioned writes and the editor's HTTP contract."""

import hashlib
import shutil
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.artifacts import OpContext, get_artifact_store, workspace_for_task_folder, write_context
from app.kernel.checkpoints import undo_group
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.notes import edit_operations, note_store
from app.notes.trash_store import get_trash_store
from app.persistence.locking import NamedLockTimeout
from app.shared import storage_utils
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID

OWNER = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
CALLER = OperationCaller.session(OWNER)
ORIGINAL = "# Title\nred red\n"
EDITS = [{"old_text": "Title", "new_text": "Blue"}, {"old_text": "Blue", "new_text": "Green"}]


@pytest.fixture
def folder(monkeypatch):
    monkeypatch.setattr(storage_utils, "use_object_storage", lambda: False)
    path = Path(resolve_user_task_folder(OWNER.username, uuid4().hex))
    path.mkdir()
    yield path
    shutil.rmtree(path)


@pytest.fixture
def note(folder):
    note_store.save_note(OWNER.username, folder.name, ORIGINAL, source="import")
    return folder


def _apply(note, version=1, caller=CALLER, **fields):
    return execute_operation("note.apply_edit", {"task_id": note.name, "base_version": version, **fields}, caller)


def _propose(note, **fields):
    return execute_operation("note.propose_edit", {"task_id": note.name, **fields}, CALLER)


def _state(note):
    return (note / "note.md").read_text(), int((note / ".note_version").read_text())


def _checkpoints(note):
    workspace = workspace_for_task_folder(str(note))
    return execute_operation("checkpoint.list", {"workspace": workspace}, CALLER).checkpoints


@pytest.mark.parametrize("operation", ["note.propose_edit", "note.apply_edit"])
def test_foreign_paper_and_trashed_notes_are_hidden(operation, note, monkeypatch):
    other = CurrentUser(username="other", clerk_user_id="clerk_other", role="user")

    def assert_hidden(caller):
        with pytest.raises(OperationError) as error:
            execute_operation(operation, {"task_id": note.name, "content": "changed", "base_version": 1}, caller)
        assert error.value.status_code == 404

    assert_hidden(OperationCaller.session(other))
    with monkeypatch.context() as m:
        m.setattr(edit_operations, "paper_document_ids", lambda username: {note.name})
        assert_hidden(CALLER)
    assert get_trash_store().trash(OWNER.clerk_user_id, "note", note.name)
    assert_hidden(CALLER)
    assert _state(note) == (ORIGINAL, 1)


def test_read_only_caller_can_preview_but_cannot_apply(note):
    reader = OperationCaller(OWNER, frozenset({"notes:read"}))
    payload = {"task_id": note.name, "content": "changed", "base_version": 1}
    assert execute_operation("note.propose_edit", payload, reader).changed
    with pytest.raises(OperationError) as error:
        execute_operation("note.apply_edit", payload, reader)
    assert error.value.status_code == 403


@pytest.mark.parametrize("task_id", ["", "..", "a/b", "a\\b"])
def test_invalid_task_id(task_id):
    with pytest.raises(OperationError) as error:
        execute_operation("note.propose_edit", {"task_id": task_id, "content": ""}, CALLER)
    assert (error.value.status_code, error.value.detail) == (400, "Invalid task ID")


@pytest.mark.parametrize(
    "fields",
    [
        {"base_version": 0},
        {"content": "x"},
        {"content": "x", "base_version": -1},
        {"base_version": 1, "content": "", "edits": EDITS},
        {"base_version": 1, "edits": []},
        {"base_version": 1, "edits": [{"old_text": "", "new_text": "x"}]},
        {"base_version": 1, "artifact": {"kind": "note.final", "key": "note"}},
        {"base_version": 1, "artifact": {"kind": "note.chapter", "key": "note", "version": 1}},
        {"base_version": 1, "content": "x", "source": "edit", "before_replace_content": "y"},
        {"base_version": 1, "content": "x", "in_flight_sha256": "abc"},
    ],
)
def test_invalid_apply_input(fields):
    with pytest.raises(OperationError) as error:
        execute_operation("note.apply_edit", {"task_id": "task", **fields}, CALLER)
    assert (error.value.code, error.value.status_code) == ("invalid_input", 422)


@pytest.mark.parametrize(("text", "count"), [("Title", 0), ("red", 2)])
def test_edits_require_one_match_after_previous_edits(note, text, count):
    with pytest.raises(OperationError) as error:
        _apply(note, edits=[EDITS[0], {"old_text": text, "new_text": ""}])
    assert (error.value.code, error.value.status_code) == ("invalid_input", 400)
    assert error.value.detail == f"Edit 2: old_text occurs {count} times"
    assert _state(note) == (ORIGINAL, 1)


def test_overlapping_matches_are_ambiguous(note):
    edits = [{"old_text": "Title", "new_text": "aaa"}, {"old_text": "aa", "new_text": "b"}]
    with pytest.raises(OperationError) as error:
        _apply(note, edits=edits)
    assert error.value.status_code == 400
    assert error.value.detail == "Edit 2: old_text occurs 2 times"
    assert _state(note) == (ORIGINAL, 1)


def test_oversized_edit_rejected(note, monkeypatch):
    monkeypatch.setattr(edit_operations, "MAX_NOTE_CONTENT_LENGTH", len(ORIGINAL))
    with pytest.raises(OperationError) as error:
        _apply(note, edits=[{"old_text": "Title", "new_text": "Long Title"}])
    assert (error.value.code, error.value.status_code) == ("invalid_input", 400)
    assert _state(note) == (ORIGINAL, 1)


@pytest.mark.parametrize("restore", ["rewind", "undo"])
def test_unregistered_note_preview_is_read_only_and_first_edit_is_reversible(folder, restore):
    with pytest.raises(OperationError) as error:
        _propose(folder, content="proposal")
    assert error.value.status_code == 404
    (folder / "note.md").write_text(ORIGINAL)
    proposal = _propose(folder, edits=EDITS)
    assert proposal.base_version == 0 and proposal.changed
    assert proposal.diff == "--- current\n+++ proposed\n@@ -1,2 +1,2 @@\n-# Title\n+# Green\n red red\n"
    unchanged = _propose(folder, content=ORIGINAL, base_version=0)
    assert not unchanged.changed and unchanged.diff == ""
    assert (folder / "note.md").read_text() == ORIGINAL
    assert not (folder / ".note_version").exists()
    legacy, = _checkpoints(folder)
    assert legacy.version_after == 1
    _assert_reversible_edit(folder, proposal.base_version, restore)


def test_enrichment_groups_legacy_history_with_the_original_body(folder):
    (folder / "note.md").write_text(ORIGINAL)
    history = folder / "note_history"
    history.mkdir()
    (history / "20260101T000000Z-note.md").write_text("# Older")
    job = OpContext("run", "agent", "run-1")
    with write_context(job):
        note_store.ensure_note_checkpoint_in_folder(str(folder), "note.md", ORIGINAL)
        note_store.save_note(OWNER.username, folder.name, "# Enriched", source="enrichment")

    saved, original, migrated = _checkpoints(folder)
    assert saved.group_id == job.group_id
    assert migrated.group_id == original.group_id != saved.group_id
    assert (original.writer_type, original.writer_id, original.run_id) == ("run", "agent", "run-1")
    undo_group(job.group_id, workspace=saved.workspace)
    assert _state(folder) == (ORIGINAL, 2)


def test_preview_reads_one_snapshot_and_reports_a_stale_base_version(note, monkeypatch):
    calls = []
    real_read = note_store.read_current_note

    def counted(username, task_id):
        calls.append((username, task_id))
        return real_read(username, task_id)

    monkeypatch.setattr(note_store, "read_current_note", counted)

    proposal = _propose(note, content="second")
    assert proposal.base_version == 1 and proposal.changed
    assert calls == [(OWNER.username, note.name)]
    with pytest.raises(OperationError) as error:
        _propose(note, content="third", base_version=0)
    assert error.value.status_code == 409
    assert error.value.details == {"server_version": 1}


@pytest.mark.parametrize("operation", ["note.propose_edit", "note.apply_edit"])
def test_note_lock_timeout_is_unavailable(operation, note, monkeypatch):
    def busy(*_args, **_kwargs):
        raise NamedLockTimeout("note")

    monkeypatch.setattr(note_store, "named_lock", busy)
    payload = {"task_id": note.name, "edits": EDITS}
    if operation == "note.apply_edit":
        payload["base_version"] = 1
    with pytest.raises(OperationError) as error:
        execute_operation(operation, payload, CALLER)
    assert (error.value.code, error.value.status_code) == ("unavailable", 503)
    assert error.value.headers == {"Retry-After": "1"}


def test_generate_always_reports_its_checkpoint_group():
    class Store:
        def list_group_checkpoints(self, workspace, group_id):
            return []

    with patch.object(edit_operations, "get_artifact_store", return_value=Store()):
        assert edit_operations._checkpoint_group("replace", "w", "g") == "g"
        assert edit_operations._checkpoint_group("generate", "w", "g") == "g"
        assert edit_operations._checkpoint_group("edit", "w", "g") is None


def test_stale_edits_and_full_replacements_preserve_newer_text(note):
    _apply(note, content="newer")
    for operation in ("note.propose_edit", "note.apply_edit"):
        for fields in ({"content": "stale"}, {"edits": EDITS}):
            with pytest.raises(OperationError) as error:
                execute_operation(operation, {"task_id": note.name, "base_version": 1, **fields}, CALLER)
            assert error.value.status_code == 409
            assert error.value.headers == {"X-Server-Version": "2"}
            assert error.value.details == {"server_version": 2}
    assert _state(note) == ("newer", 2)
    assert len(_checkpoints(note)) == 2


def test_only_the_editor_finishes_a_save_whose_receipt_was_lost(note):
    agent = replace(CALLER, writer_type="agent", token_id="token-1")
    assert _apply(note, content="newer").version == 2
    assert _apply(note, content="newer").version == 2
    with pytest.raises(OperationError) as error:
        _apply(note, caller=agent, content="newer")
    assert error.value.status_code == 409
    assert error.value.details == {"server_version": 2}
    assert _state(note) == ("newer", 2)
    assert len(_checkpoints(note)) == 2


def test_only_full_content_can_supersede_an_in_flight_save(note, monkeypatch):
    save = note_store.save_note
    digest = hashlib.sha256(b"in flight").hexdigest()

    def concurrent_save(*args, **kwargs):
        save(OWNER.username, note.name, "in flight", source="edit", expected_version=1)
        return save(*args, **kwargs)

    with monkeypatch.context() as m, pytest.raises(OperationError) as error:
        m.setattr(note_store, "save_note", concurrent_save)
        _apply(note, edits=EDITS, in_flight_sha256=digest)
    assert error.value.status_code == 409
    assert _state(note) == ("in flight", 2)
    assert _apply(note, content="complete", in_flight_sha256=digest).version == 3
    assert _state(note) == ("complete", 3)


def _assert_reversible_edit(note, base_version, restore):
    result = _apply(note, version=base_version, edits=EDITS)
    assert _state(note) == ("# Green\nred red\n", base_version + 1)
    latest, previous = _checkpoints(note)
    assert result.checkpoint_group_id == latest.group_id
    assert latest.version_before == previous.version_after == 1
    if restore == "rewind":
        execute_operation("checkpoint.rewind", {"checkpoint_id": previous.id}, CALLER)
    else:
        undo_group(result.checkpoint_group_id, workspace=latest.workspace)
    assert _state(note) == (ORIGINAL, base_version + 2)
    assert previous.group_id != latest.group_id
    store = get_artifact_store()
    assert store.read_text(store.head(latest.workspace, "note.final", "note")) == ORIGINAL


def test_failed_checkpoint_rolls_back_and_allows_same_version_retry(note, monkeypatch):
    capture = Mock()
    monkeypatch.setattr(edit_operations, "capture_error", capture)
    with patch.object(note_store, "record_note_final", side_effect=RuntimeError("offline")):
        with pytest.raises(OperationError) as error:
            _apply(note, content="updated")
    assert (error.value.status_code, error.value.detail) == (500, "Failed to save note")
    capture.assert_called_once_with(error.value.__cause__, context="note-save")
    assert _state(note) == (ORIGINAL, 1)
    assert len(_checkpoints(note)) == 1
    assert _apply(note, content="updated").version == 2
    assert _state(note) == ("updated", 2)


def test_artifact_version_is_pinned_and_scoped_to_this_task(note, data_tmp_path):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(note))
    ref = {"kind": "note.merged", "key": "merged", "version": 1}
    store.put_text(workspace_for_task_folder(str(data_tmp_path / "other")), "note.merged", "merged", "other")
    with pytest.raises(OperationError) as error:
        _apply(note, artifact=ref)
    assert error.value.status_code == 404
    store.put_text(workspace, "note.merged", "merged", "first")
    store.put_text(workspace, "note.merged", "merged", "second")
    proposal = _propose(note, artifact=ref)
    assert "+first" in proposal.diff
    _apply(note, version=proposal.base_version, artifact=ref)
    assert _state(note) == ("first", 2)


def test_editor_can_save_a_snapshot_before_replacing_content(note):
    _apply(note, content="replacement", before_replace_content="unsaved")
    latest, snapshot, _ = _checkpoints(note)
    store = get_artifact_store()
    assert store.read_text(store.get(snapshot.workspace, "note.final", "note", snapshot.version_after)) == "unsaved"
    assert latest.version_before == snapshot.version_after
    assert _state(note) == ("replacement", 2)


def test_only_editor_saves_coalesce(note):
    first = _apply(note, content="user", source="edit")
    assert _apply(note, 2, content="continued", source="edit").checkpoint_group_id is None
    run = replace(CALLER, writer_type="run", writer_id=OWNER.username, run_id="run-1")
    second = _apply(note, 3, run, content="agent", source="edit")
    other = replace(run, writer_id="agent-2", run_id="run-2")
    third = _apply(note, 4, other, content="second agent", source="edit")
    fourth = _apply(note, 5, other, content="continued", source="edit")
    assert fourth.checkpoint_group_id and fourth.checkpoint_group_id != third.checkpoint_group_id
    assert _state(note) == ("continued", 6)
    latest, previous, agent, user, _ = _checkpoints(note)
    assert (user.group_id, agent.group_id, previous.group_id, latest.group_id) == (
        first.checkpoint_group_id,
        second.checkpoint_group_id,
        third.checkpoint_group_id,
        fourth.checkpoint_group_id,
    )
    assert (agent.writer_type, agent.writer_id, agent.run_id) == ("run", OWNER.username, "run-1")
    assert (latest.writer_type, latest.writer_id, latest.run_id) == ("run", "agent-2", "run-2")


def test_put_response_conflict_and_lock_timeout(unified_authenticated_client, note, monkeypatch):
    url = f"/api/html_notes/task/{note.name}/note"
    put = unified_authenticated_client.put
    saved = put(url, json={"content": "new", "version": 1})
    assert saved.status_code == 200, saved.text
    data = saved.json()
    assert set(data) == {"success", "saved_at", "version"}
    assert data["success"] is True and data["version"] == 2 and data["saved_at"].endswith("Z")
    for version in (1, -1):
        conflict = put(url, json={"content": "stale", "version": version})
        assert conflict.status_code == 409
        assert conflict.headers["X-Server-Version"] == "2"
        assert conflict.json()["detail"] == f"Version conflict: your version {version} does not match server version 2"
    monkeypatch.setattr(note_store, "save_note", Mock(side_effect=NamedLockTimeout("note")))
    busy = put(url, json={"content": "busy", "version": 2})
    assert busy.status_code == 503
    assert busy.headers["Retry-After"] == "1"
    assert busy.json()["detail"] == "Another save is in progress for this note; retry shortly"
    assert _state(note) == ("new", 2)
