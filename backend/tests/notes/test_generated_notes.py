"""Generated note write-back keeps the user's newer draft and stores the generation in history."""

from __future__ import annotations

import os
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta

import pytest

from app.kernel.artifacts import (
    OpContext,
    get_artifact_store,
    workspace_for_task_folder,
    write_context,
)
from app.kernel.checkpoints import undo_group
from app.notes import generated_notes, note_helpers, note_store
from app.notes.generated_notes import GeneratedSave, save_generated_note

NOW = datetime.now(UTC)
REPORT = {"passed": True, "issues": [], "issue_count": 0, "metrics": {}}


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())
    return tmp_path


@pytest.fixture
def acceptance(monkeypatch):
    calls: list[str | None] = []

    def validate(_folder, _content, *, language):
        calls.append(language)
        return REPORT

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", validate)
    return calls


def _save(content: str, *, source: str = "edit", now: datetime = NOW, **kwargs):
    return note_store.save_note("owner", "task-1", content, source=source, now=now, **kwargs)


def _history(folder):
    workspace = workspace_for_task_folder(str(folder))
    return get_artifact_store().history(workspace, "note.final", "note")


def _body(folder, name: str = "note.md") -> str | None:
    return note_helpers._read_file_content("owner", "task-1", name)


def test_unchanged_note_becomes_the_current_body_with_acceptance(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))

    saved = save_generated_note(
        "owner", "task-1", "# generated", base_version=1, file_name="note.md", language="中文"
    )

    assert saved == GeneratedSave(version=2, file_name="note.md", kept_current=False)
    assert _body(folder) == "# generated"
    assert note_helpers._get_note_version("owner", "task-1") == 2
    head = get_artifact_store().head(workspace_for_task_folder(str(folder)), "note.final", "note")
    assert head.validation_report["file_name"] == "note.md"
    assert head.validation_report["acceptance"] == REPORT
    assert acceptance == ["中文"]


def test_user_save_during_generation_keeps_user_body_and_history_holds_generation(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save("# user edit", source="edit", now=NOW)

    saved = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")

    assert saved == GeneratedSave(version=2, file_name="note.md", kept_current=True)
    assert _body(folder) == "# user edit"
    assert note_helpers._get_note_version("owner", "task-1") == 2
    snapshots = note_store.list_snapshots("owner", "task-1")
    assert snapshots[0].source == "generate"
    assert note_store.read_snapshot("owner", "task-1", snapshots[0].id).content == "# generated"

    restored = note_store.restore_snapshot("owner", "task-1", snapshots[0].id, expected_version=2)
    assert restored.content == "# generated"
    assert _body(folder) == "# generated"
    remaining = [
        note_store.read_snapshot("owner", "task-1", snapshot.id).content
        for snapshot in note_store.list_snapshots("owner", "task-1")
    ]
    assert "# user edit" in remaining


def test_rename_during_generation_keeps_one_body_and_records_the_generation(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save(
        "# user renamed",
        source="rename",
        file_name="renamed.md",
        expected_version=1,
        expected_file_name="note.md",
        remove_file_names=("note.md",),
        now=NOW,
    )

    saved = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")

    assert saved == GeneratedSave(version=2, file_name="renamed.md", kept_current=True)
    assert sorted(path.name for path in folder.iterdir() if path.suffix == ".md") == ["renamed.md"]
    assert _body(folder, "renamed.md") == "# user renamed"
    snapshots = note_store.list_snapshots("owner", "task-1")
    assert snapshots[0].source == "generate"
    assert snapshots[0].note_file == "renamed.md"
    assert note_store.read_snapshot("owner", "task-1", snapshots[0].id).content == "# generated"

    restored = note_store.restore_snapshot("owner", "task-1", snapshots[0].id, expected_version=2)
    assert restored.content == "# generated"
    assert sorted(path.name for path in folder.iterdir() if path.suffix == ".md") == ["renamed.md"]
    assert _body(folder, "renamed.md") == "# generated"


def test_another_generation_from_base_zero_wins_and_the_later_draft_keeps_history(folder, acceptance):
    first = save_generated_note("owner", "task-1", "# first", base_version=0, file_name="note.md")
    second = save_generated_note("owner", "task-1", "# second", base_version=0, file_name="note.md")

    assert first == GeneratedSave(version=1, file_name="note.md", kept_current=False)
    assert second == GeneratedSave(version=1, file_name="note.md", kept_current=True)
    assert _body(folder) == "# first"
    snapshots = note_store.list_snapshots("owner", "task-1")
    assert [snapshot.source for snapshot in snapshots] == ["generate"]
    assert note_store.read_snapshot("owner", "task-1", snapshots[0].id).content == "# second"


def test_identical_draft_from_base_zero_reports_saved_without_a_new_version(folder, acceptance):
    save_generated_note("owner", "task-1", "# same", base_version=0, file_name="note.md")
    history_before = len(_history(folder))

    saved = save_generated_note("owner", "task-1", "# same", base_version=0, file_name="note.md")

    assert saved == GeneratedSave(version=1, file_name="note.md", kept_current=False)
    assert len(_history(folder)) == history_before
    assert note_store.list_snapshots("owner", "task-1") == []


def test_repeated_save_records_one_generation_version_and_user_edits_still_save(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save("# user edit", source="edit", now=NOW)
    first = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")
    history_before = len(_history(folder))

    second = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")

    assert first == second == GeneratedSave(version=2, file_name="note.md", kept_current=True)
    assert len(_history(folder)) == history_before
    saved = _save(
        "# user continues", source="edit", now=NOW + timedelta(seconds=400), expected_version=2
    )
    assert saved.version == 3
    assert _body(folder) == "# user continues"
    assert note_store.list_snapshots("owner", "task-1")[0].source == "generate"


def test_resumed_write_of_the_same_draft_finishes_without_a_second_version(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    (folder / "note.md").write_text("# generated", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 2)

    saved = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")

    assert saved == GeneratedSave(version=2, file_name="note.md", kept_current=False)
    assert _body(folder) == "# generated"
    assert note_helpers._get_note_version("owner", "task-1") == 2
    head = get_artifact_store().head(workspace_for_task_folder(str(folder)), "note.final", "note")
    assert head.validation_report["acceptance"] == REPORT


def test_user_save_between_check_and_save_lands_in_history(folder, acceptance, monkeypatch):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    real_save = note_store.save_note
    raced = []

    def race(username, task_id, content, **kwargs):
        if kwargs.get("source") == "generate" and not raced:
            raced.append(True)
            real_save("owner", "task-1", "# user edit", source="edit", now=NOW)
            raise note_store.NoteVersionConflict(2)
        return real_save(username, task_id, content, **kwargs)

    monkeypatch.setattr(note_store, "save_note", race)
    saved = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")

    assert raced == [True]
    assert saved == GeneratedSave(version=2, file_name="note.md", kept_current=True)
    assert _body(folder) == "# user edit"
    assert [snapshot.source for snapshot in note_store.list_snapshots("owner", "task-1")][0:1] == ["generate"]


def test_before_replace_failure_writes_nothing_on_the_normal_path(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    history_before = len(_history(folder))

    def cancel() -> None:
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError, match="cancelled"):
        save_generated_note(
            "owner", "task-1", "# generated", base_version=1, before_replace=cancel
        )

    assert _body(folder) == "# v1"
    assert note_helpers._get_note_version("owner", "task-1") == 1
    assert len(_history(folder)) == history_before
    assert note_store.list_snapshots("owner", "task-1") == []


def test_before_replace_failure_writes_nothing_when_preserving_the_user_body(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save("# user edit", source="edit", now=NOW)
    history_before = len(_history(folder))
    called = []

    def cancel() -> None:
        called.append(True)
        raise RuntimeError("cancelled")

    with pytest.raises(RuntimeError, match="cancelled"):
        save_generated_note(
            "owner", "task-1", "# generated", base_version=1, before_replace=cancel
        )

    assert called == [True]
    assert _body(folder) == "# user edit"
    assert note_helpers._get_note_version("owner", "task-1") == 2
    assert len(_history(folder)) == history_before
    assert [snapshot.source for snapshot in note_store.list_snapshots("owner", "task-1")] == ["import"]


def test_history_write_failure_propagates_and_keeps_the_user_body(folder, acceptance, monkeypatch):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save("# user edit", source="edit", now=NOW)
    history_before = len(_history(folder))

    def fail(*_args, **_kwargs):
        raise RuntimeError("artifact store offline")

    monkeypatch.setattr(generated_notes, "record_note_final", fail)
    with pytest.raises(RuntimeError, match="artifact store offline"):
        save_generated_note("owner", "task-1", "# generated", base_version=1)

    assert _body(folder) == "# user edit"
    assert note_helpers._get_note_version("owner", "task-1") == 2
    assert len(_history(folder)) == history_before


def test_html_save_records_generated_body_and_keeps_markdown_file(folder, acceptance):
    _save("# markdown", source="import", now=NOW - timedelta(seconds=10))

    saved = save_generated_note(
        "owner", "task-1", "<h1>generated</h1>", base_version=1, file_name="note.html", language="English"
    )

    assert saved == GeneratedSave(version=2, file_name="note.html", kept_current=False)
    assert _body(folder, "note.html") == "<h1>generated</h1>"
    assert _body(folder, "note.md") == "# markdown"
    head = get_artifact_store().head(workspace_for_task_folder(str(folder)), "note.final", "note")
    assert head.validation_report == {"file_name": "note.html"}
    assert acceptance == []


def test_html_conflict_stores_the_draft_in_history_without_acceptance(folder, acceptance):
    _save("<p>first</p>", source="import", file_name="note.html", now=NOW - timedelta(seconds=10))
    _save("<p>user edit</p>", source="edit", file_name="note.html", now=NOW)

    saved = save_generated_note(
        "owner", "task-1", "<p>generated</p>", base_version=1, file_name="note.html", language="English"
    )

    assert saved == GeneratedSave(version=2, file_name="note.html", kept_current=True)
    assert _body(folder, "note.html") == "<p>user edit</p>"
    snapshots = note_store.list_snapshots("owner", "task-1")
    assert snapshots[0].source == "generate"
    assert snapshots[0].note_file == "note.html"
    content = note_store.read_snapshot("owner", "task-1", snapshots[0].id)
    assert content.content == "<p>generated</p>"
    assert content.acceptance is None
    assert acceptance == []


def _head(folder):
    return get_artifact_store().head(workspace_for_task_folder(str(folder)), "note.final", "note")


def _conflicted_generation(folder, acceptance):
    _save("# v1", source="import", now=NOW - timedelta(seconds=10))
    _save("# user edit", source="edit", now=NOW)
    saved = save_generated_note("owner", "task-1", "# generated", base_version=1, file_name="note.md")
    assert saved == GeneratedSave(version=2, file_name="note.md", kept_current=True)
    generated = _history(folder)[-1]
    assert generated.producer == "user:generate"
    return generated


def test_undo_of_agent_edit_after_conflict_restores_user_body(folder, acceptance, monkeypatch):
    generated = _conflicted_generation(folder, acceptance)
    assert generated.status == "superseded"
    assert generated.validation_report.get("kept_aside") is True
    assert generated.validation_report.get("acceptance") == REPORT

    monkeypatch.setattr(note_store, "_note_owner_for_workspace", lambda workspace: ("owner", "task-1"))
    agent = OpContext("run", "token:agent-1", "run-1")
    with write_context(agent):
        _save("# user edit\n\nagent line", source="replace", now=NOW + timedelta(seconds=20), expected_version=2)

    result = undo_group(agent.group_id)

    head = _head(folder)
    assert [change.target_version for change in result.changes] == [2]
    assert head.version == 5
    assert get_artifact_store().read_text(head) == "# user edit"
    assert _body(folder) == "# user edit"
    assert note_store.read_current_note("owner", "task-1").content == "# user edit"


def test_text_at_skips_conflicted_generation_and_returns_user_body(folder, acceptance, monkeypatch):
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: False)
    generated = _conflicted_generation(folder, acceptance)
    cutoff = generated.created_at.replace(tzinfo=UTC) + timedelta(seconds=1)
    _save(
        "# user continues",
        source="replace",
        now=cutoff + timedelta(seconds=10),
        expected_version=2,
    )
    later = (cutoff + timedelta(seconds=60)).timestamp()
    os.utime(folder / "note.md", (later, later))

    assert note_store.text_at("owner", "task-1", cutoff) == "# user edit"


def test_adopting_conflicted_generation_makes_it_the_effective_body(folder, acceptance, monkeypatch):
    generated = _conflicted_generation(folder, acceptance)
    snapshot = next(item for item in note_store.list_snapshots("owner", "task-1") if item.source == "generate")
    adopted_at = generated.created_at.replace(tzinfo=UTC) + timedelta(seconds=5)
    restored = note_store.restore_snapshot("owner", "task-1", snapshot.id, expected_version=2, now=adopted_at)

    assert restored.content == "# generated"
    adopted = _head(folder)
    assert adopted.status == "accepted"
    assert get_artifact_store().read_text(adopted) == "# generated"
    assert not (adopted.validation_report or {}).get("kept_aside")
    assert _body(folder) == "# generated"

    monkeypatch.setattr(note_store, "_note_owner_for_workspace", lambda workspace: ("owner", "task-1"))
    agent = OpContext("run", "token:agent-1", "run-2")
    with write_context(agent):
        _save(
            "# generated\n\nagent line",
            source="replace",
            now=adopted_at + timedelta(seconds=20),
            expected_version=3,
        )
    result = undo_group(agent.group_id)

    head = _head(folder)
    assert [change.target_version for change in result.changes] == [adopted.version]
    assert get_artifact_store().read_text(head) == "# generated"
    assert _body(folder) == "# generated"

    cutoff = adopted_at + timedelta(seconds=10)
    later = (cutoff + timedelta(seconds=60)).timestamp()
    os.utime(folder / "note.md", (later, later))
    assert note_store.text_at("owner", "task-1", cutoff) == "# generated"


def test_conflicted_generation_stays_in_history_with_acceptance(folder, acceptance):
    generated = _conflicted_generation(folder, acceptance)

    assert generated.validation_report.get("acceptance") == REPORT
    assert generated.validation_report.get("kept_aside") is True
    snapshots = note_store.list_snapshots("owner", "task-1")
    assert [snapshot.source for snapshot in snapshots] == ["generate", "import"]
    stored = note_store.read_snapshot("owner", "task-1", snapshots[0].id)
    assert stored.content == "# generated"
