"""Whole-note streaming saves use the version the generation started from."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy.exc import OperationalError
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import streaming
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.note_generation.stepwise.pipeline import StepwiseResult
from app.notes import note_helpers, note_store
from app.persistence import outage
from app.shared import path_helper, storage_utils

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

USER_EDIT = "# User edit\n\nsaved while generation ran"
GENERATED = "# Generated\n\nnew body\n"
KEPT_MESSAGE = (
    "You edited this note while it was being generated, so your text stays. "
    "The generated version is in version history."
)
REPORT = {"passed": True, "issues": [], "issue_count": 0, "metrics": {}}


@pytest.fixture(autouse=True)
def local_storage(monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    monkeypatch.setattr(storage_utils, "use_object_storage", lambda: False)


@pytest.fixture
def folder(tmp_path, monkeypatch):
    task_folder = tmp_path / "tasks" / "test-task"
    task_folder.mkdir(parents=True)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *_args: str(task_folder))
    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", lambda *_args, **_kwargs: REPORT)
    return task_folder


@pytest.fixture
def created():
    ids: list[str] = []
    yield ids
    with Session(engine) as session:
        for task_id in ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.fixture(autouse=True)
def fast_outage(monkeypatch):
    monkeypatch.setattr(outage, "RETRY_SECONDS", 0.01)
    monkeypatch.setattr(streaming, "_SAVE_PATIENCE_SECONDS", 5.0)


def _start_task(username: str, created: list[str]) -> str:
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model="gpt-4",
        original_filename="generated",
        clerk_user_id=f"clerk_{username}",
        short_id="test-task",
    )
    created.append(task.id)
    task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=5)
    return task.id


def _seed_note(username: str, content: str = "# Original\n\nold body\n") -> int:
    note_store.save_note(username, "test-task", content, source="import", file_name="note.md")
    return note_helpers._get_note_version(username, "test-task")


def _events(chunks: list[str]) -> list[dict]:
    return [json.loads(chunk[6:]) for chunk in chunks if chunk.startswith("data: ")]


def _run_stream(
    kind: str,
    *,
    username: str,
    folder,
    task_id: str,
    base_version: int,
    generate=None,
    commit=None,
    rollback=None,
) -> list[dict]:
    def on_generate() -> None:
        if generate is not None:
            generate()

    if kind in {"single", "v2"}:
        def fake_text_stream(**_kwargs):
            on_generate()
            return iter([GENERATED, "[DONE]"])

        generator = (
            streaming.generate_note_stream_sse
            if kind == "single"
            else streaming.generate_note_stream_v2_sse
        )
        with (
            patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
            patch.object(streaming, "finalize_single_note", side_effect=lambda content, _folder: content),
            patch.object(streaming, "generate_markdown_note_stream", side_effect=fake_text_stream),
        ):
            chunks = list(
                generator(
                    base_version=base_version,
                    task_folder=str(folder),
                    model="gpt-4",
                    language="English",
                    max_tokens=4000,
                    provider="openai",
                    task_id=task_id,
                    username=username,
                )
            )
        return _events(chunks)

    if kind == "chaptered":
        def fake_chaptered(task_folder, model, **kwargs):
            on_generate()
            kwargs["on_event"]({"type": "stage", "stage": "merge"})
            return GENERATED, None

        with (
            patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
            patch.object(streaming, "generate_chaptered_note", side_effect=fake_chaptered),
        ):
            chunks = list(
                streaming.generate_chaptered_note_stream_sse(
                    base_version=base_version,
                    task_folder=str(folder),
                    model="gpt-4",
                    language="English",
                    provider="custom",
                    task_id=task_id,
                    username=username,
                    clerk_user_id=None,
                )
            )
        return _events(chunks)

    def fake_stepwise(_context, _plan, **_kwargs):
        on_generate()
        return StepwiseResult(
            updated=True,
            markdown=GENERATED,
            tokens=0,
            commit=commit,
            rollback=rollback,
        )

    with patch.object(streaming, "run_stepwise_regeneration", side_effect=fake_stepwise):
        chunks = list(
            streaming.generate_stepwise_note_stream_sse(
                base_version=base_version,
                task_folder=str(folder),
                context=SimpleNamespace(catalog=SimpleNamespace(language="English", steps=[])),
                plan=None,
                model="gpt-4",
                language="English",
                provider="openai",
                task_id=task_id,
                username=username,
                clerk_user_id=None,
            )
        )
    return _events(chunks)


def _saved_generation_contents(username: str) -> list[str]:
    contents = []
    for snapshot in note_store.list_snapshots(username, "test-task"):
        if snapshot.source == "generate":
            saved = note_store.read_snapshot(username, "test-task", snapshot.id)
            assert saved is not None
            contents.append(saved.content)
    return contents


@pytest.mark.parametrize("kind", ["single", "v2", "chaptered", "stepwise"])
def test_user_edit_during_generation_keeps_body_and_records_draft(kind, created_test_user, created, folder):
    username = created_test_user
    base_version = _seed_note(username)
    task_id = _start_task(username, created)
    events = _run_stream(
        kind,
        username=username,
        folder=folder,
        task_id=task_id,
        base_version=base_version,
        generate=lambda: note_store.save_note(
            username,
            "test-task",
            USER_EDIT,
            source="edit",
            expected_version=base_version,
            file_name="note.md",
        ),
    )

    done = events[-1]
    assert done["type"] == "done"
    assert done["kept_current"] is True
    assert done["final_content"] == USER_EDIT
    if kind == "v2":
        assert "total_chunks" in done

    assert note_store.read_current_note(username, "test-task").content == USER_EDIT
    assert (folder / "note.md").read_text(encoding="utf-8") == USER_EDIT
    assert GENERATED in _saved_generation_contents(username)

    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED
    assert task.result["kept_current"] is True
    assert task.result["message"] == KEPT_MESSAGE
    assert task.result["char_count"] == len(USER_EDIT)


@pytest.mark.parametrize("kind", ["single", "v2", "chaptered", "stepwise"])
def test_unchanged_note_saves_generated_body_without_kept_current(kind, created_test_user, created, folder):
    username = created_test_user
    base_version = _seed_note(username)
    task_id = _start_task(username, created)
    events = _run_stream(
        kind,
        username=username,
        folder=folder,
        task_id=task_id,
        base_version=base_version,
    )

    done = events[-1]
    assert done["type"] == "done"
    assert "kept_current" not in done
    assert done["final_content"] == GENERATED
    if kind == "v2":
        assert done["total_chunks"] == 1

    assert note_store.read_current_note(username, "test-task").content == GENERATED
    assert (folder / "note.md").read_text(encoding="utf-8") == GENERATED
    assert note_helpers._get_note_version(username, "test-task") == base_version + 1

    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED
    assert "kept_current" not in task.result
    assert task.result["message"] == "Note generated successfully"


def test_stepwise_kept_current_commits_and_does_not_roll_back(created_test_user, created, folder):
    username = created_test_user
    base_version = _seed_note(username)
    task_id = _start_task(username, created)
    committed: list[int] = []
    rolled_back: list[int] = []
    events = _run_stream(
        "stepwise",
        username=username,
        folder=folder,
        task_id=task_id,
        base_version=base_version,
        generate=lambda: note_store.save_note(
            username,
            "test-task",
            USER_EDIT,
            source="edit",
            expected_version=base_version,
            file_name="note.md",
        ),
        commit=lambda: committed.append(1),
        rollback=lambda: rolled_back.append(1),
    )

    assert events[-1]["kept_current"] is True
    assert committed == [1]
    assert rolled_back == []
    assert note_store.read_current_note(username, "test-task").content == USER_EDIT
    assert GENERATED in _saved_generation_contents(username)


def test_second_generation_from_base_zero_wins_and_first_draft_keeps_history(created_test_user, created, folder):
    username = created_test_user
    first_task = _start_task(username, created)
    second_task = _start_task(username, created)
    with (
        patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
        patch.object(streaming, "finalize_single_note", side_effect=lambda content, _folder: content),
        patch.object(
            streaming,
            "generate_markdown_note_stream",
            side_effect=[iter(["# First draft\n", "[DONE]"]), iter(["# Second draft\n", "[DONE]"])],
        ),
    ):
        first = streaming.generate_note_stream_sse(
            base_version=0,
            task_folder=str(folder),
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id=first_task,
            username=username,
        )
        first_chunks = []
        while True:
            chunk = next(first)
            first_chunks.append(chunk)
            event = json.loads(chunk.removeprefix("data: ")) if chunk.startswith("data: ") else {}
            if event.get("type") == "content":
                break

        second = streaming.generate_note_stream_sse(
            base_version=0,
            task_folder=str(folder),
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id=second_task,
            username=username,
        )
        second_chunks = list(second)
        first_chunks.extend(first)

    second_done = _events(second_chunks)[-1]
    first_done = _events(first_chunks)[-1]
    assert "kept_current" not in second_done
    assert first_done["kept_current"] is True
    assert first_done["final_content"] == "# Second draft\n"

    assert note_store.read_current_note(username, "test-task").content == "# Second draft\n"
    assert (folder / "note.md").read_text(encoding="utf-8") == "# Second draft\n"
    assert "# First draft\n" in _saved_generation_contents(username)
    assert task_manager.get_task(second_task).status == TaskStatus.COMPLETED
    assert task_manager.get_task(first_task).status == TaskStatus.COMPLETED


def test_database_outage_retry_keeps_user_edit_and_completes(created_test_user, created, folder):
    username = created_test_user
    base_version = _seed_note(username)
    task_id = _start_task(username, created)
    real_save = note_store.save_note
    attempts = 0

    def flaky_save(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OperationalError(
                "SELECT", {}, Exception("server closed the connection unexpectedly")
            )
        return real_save(*args, **kwargs)

    with (
        patch.object(streaming, "_resolve_stream_provider", return_value="openai"),
        patch.object(streaming, "finalize_single_note", side_effect=lambda content, _folder: content),
        patch.object(streaming, "generate_markdown_note_stream", return_value=iter([GENERATED, "[DONE]"])),
        patch.object(note_store, "save_note", side_effect=flaky_save),
    ):
        stream = streaming.generate_note_stream_sse(
            base_version=base_version,
            task_folder=str(folder),
            model="gpt-4",
            language="English",
            max_tokens=4000,
            provider="openai",
            task_id=task_id,
            username=username,
        )
        chunks: list[str] = []
        while True:
            try:
                chunk = next(stream)
            except StopIteration:
                break
            chunks.append(chunk)
            if chunk == ": ping\n\n":
                note_store.save_note(
                    username,
                    "test-task",
                    USER_EDIT,
                    source="edit",
                    expected_version=base_version,
                    file_name="note.md",
                )

    events = _events(chunks)
    assert any(chunk == ": ping\n\n" for chunk in chunks)
    assert events[-1]["type"] == "done"
    assert events[-1]["kept_current"] is True
    assert events[-1]["final_content"] == USER_EDIT
    assert note_store.read_current_note(username, "test-task").content == USER_EDIT
    assert GENERATED in _saved_generation_contents(username)
    task = task_manager.get_task(task_id)
    assert task.status == TaskStatus.COMPLETED
    assert task.result["kept_current"] is True
