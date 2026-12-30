"""Saving a chat branch as a note writes through the shared import path and cleans its display name."""

from __future__ import annotations

import os

from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.notes import note_creation, note_helpers, share_helpers
from app.notes.note_creation import create_markdown_note
from tests.conftest import delete_user


def test_exported_note_reuses_the_shared_import_write_and_strips_controls_from_its_name(
    created_test_user, monkeypatch, tmp_path
):
    username = created_test_user
    clerk_user_id = f"clerk_{username}"
    task_root = tmp_path / "tasks"
    task_root.mkdir()
    task_root = str(task_root)

    for module in (note_helpers, share_helpers):
        monkeypatch.setattr(module, "_use_object_storage", lambda: False)
    monkeypatch.setattr(share_helpers, "get_user_tasks_dir", lambda *args: task_root)
    monkeypatch.setattr(share_helpers, "resolve_user_task_folder", lambda username, task_id: task_root)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda username, task_id: task_root)
    monkeypatch.setattr(note_creation, "resolve_user_task_folder", lambda username, task_id: task_root)

    calls: list[tuple] = []
    original_save = share_helpers.save_imported_note

    def recording_save(username: str, task_id: str, file_name: str, content: str) -> None:
        calls.append((username, task_id, file_name, content))
        original_save(username, task_id, file_name, content)

    monkeypatch.setattr(note_creation, "save_imported_note", recording_save, raising=False)

    created = create_markdown_note(
        username=username,
        clerk_user_id=clerk_user_id,
        title="Clean‮Title\x07\x85⁦",
        content="# Clean\n\nBody\n",
        source_conversation_id="conversation-1",
    )

    assert created.title == "CleanTitle"
    assert created.file_name == "CleanTitle.md"
    assert [call[2] for call in calls] == ["CleanTitle.md"]
    assert calls[0][3] == "# Clean\n\nBody\n"
    assert os.path.isfile(os.path.join(task_root, "CleanTitle.md"))
    with open(os.path.join(task_root, "CleanTitle.md"), encoding="utf-8") as handle:
        assert handle.read() == "# Clean\n\nBody\n"
    with open(os.path.join(task_root, ".note_version"), encoding="utf-8") as handle:
        assert handle.read() == "1"

    try:
        with Session(engine) as session:
            task = session.get(TaskJob, created.task_id)
            assert task is not None
            assert (task.display_name, task.result) == (
                "CleanTitle",
                {"exported_from_conversation": "conversation-1"},
            )
    finally:
        with Session(engine) as session:
            task = session.get(TaskJob, created.task_id)
            if task is not None:
                session.delete(task)
                session.commit()
        delete_user(username)
