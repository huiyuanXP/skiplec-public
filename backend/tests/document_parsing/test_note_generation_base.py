"""Generation starts from the note version the user saw and keeps a newer save made while it ran."""

# suggestion_tasks binds validate_user_model_access at import time; load it before tests patch the helper.
from __future__ import annotations

from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlmodel import Session

from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import note_routes, processors, task_routes
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.learning import suggestion_tasks  # noqa: F401
from app.note_generation.chaptered.models import Outline, Usage
from app.note_generation.chaptered.pipeline import OutlinePlan
from app.notes import note_helpers, note_store
from app.persistence.locking import NamedLockTimeout
from tests.note_generation.test_chaptered_writer import TEXTS, _index, _outline

KEPT_CURRENT_MESSAGE = (
    "You edited this note while it was being generated, so your text stays. "
    "The generated version is in version history."
)
ACCEPTANCE = {"passed": True, "issues": [], "issue_count": 0, "metrics": {}}
USER = CurrentUser(clerk_user_id="clerk_testuser", username="testuser", role="user")


@pytest.fixture
def note_folder(tmp_path, monkeypatch):
    folder = tmp_path / "task-1"
    folder.mkdir()
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(
        note_helpers, "resolve_user_task_folder", lambda username, task_id: str(tmp_path / task_id)
    )
    monkeypatch.setattr(note_helpers, "_get_task_lock", lambda *args, **kwargs: nullcontext())
    monkeypatch.setattr(note_store, "named_lock", lambda *args, **kwargs: nullcontext())
    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", lambda *args, **kwargs: ACCEPTANCE)
    return folder


def _completed_result(manager: MagicMock) -> dict:
    calls = [call for call in manager.update_task_status.call_args_list if len(call.args) >= 2]
    completed = [call for call in calls if call.args[1] == TaskStatus.COMPLETED]
    assert len(completed) == 1, manager.update_task_status.call_args_list
    result = completed[0].kwargs["result"]
    return result


def _snapshot_contents(username: str, task_id: str) -> list[tuple[str, str]]:
    snapshots = note_store.list_snapshots(username, task_id)
    return [
        (snapshot.source, note_store.read_snapshot(username, task_id, snapshot.id).content)
        for snapshot in snapshots
    ]


def _note_routes_patches(folder, tasks):
    return (
        patch.object(note_routes, "resolve_endpoint_for_dispatch", return_value="builtin"),
        patch.object(note_routes, "validate_user_model_access"),
        patch.object(note_routes.gpt_handler, "get_endpoint_config", return_value=SimpleNamespace(endpoint_id="builtin")),
        patch.object(note_routes, "check_negative_balance"),
        patch.object(note_routes, "resolve_task_folder_or_raise", return_value=str(folder)),
        patch.object(note_routes.trash, "ensure_live_note"),
        patch.object(note_routes, "paper_document_ids", return_value=set()),
        patch.object(note_routes, "task_manager", tasks),
        patch("app.document_parsing.helpers.resolve_endpoint_for_dispatch", return_value="builtin"),
        patch("app.document_parsing.helpers.validate_user_model_access"),
    )


def test_manual_markdown_generation_keeps_a_save_made_while_it_ran(note_folder):
    note_store.save_note("testuser", "task-1", "# v1", source="import")
    tasks = MagicMock()
    tasks.create_task.return_value = SimpleNamespace(id="gen-1")
    background = MagicMock()
    background.add_task.side_effect = lambda fn, *args, **kwargs: fn(*args, **kwargs)

    def generate(**kwargs):
        note_store.save_note("testuser", "task-1", "# user edit", source="edit")
        return "# generated"

    patches = _note_routes_patches(note_folder, tasks)
    with (
        patches[0],
        patches[1],
        patches[2],
        patches[3],
        patches[4],
        patches[5],
        patches[6],
        patches[7],
        patches[8],
        patches[9],
        patch.object(note_routes, "generate_note_from_task", side_effect=generate),
        patch.object(note_routes, "finish_generation"),
    ):
        response = note_routes.generate_note_manually(
            background_tasks=background,
            task_folder="task-1",
            model="gpt-6-luna",
            provider="builtin",
            mode="single",
            current_user=USER,
        )

    assert response["task_id"] == "gen-1"
    assert tasks.create_task.call_args.kwargs["result"]["note_base_version"] == 1
    result = _completed_result(tasks)
    assert result["kept_current"] is True
    assert result["message"] == KEPT_CURRENT_MESSAGE
    assert (note_folder / "note.md").read_text(encoding="utf-8") == "# user edit"
    assert _snapshot_contents("testuser", "task-1")[0] == ("generate", "# generated")
    assert note_store.current_note_version("testuser", "task-1") == 2


def test_manual_html_generation_keeps_a_save_made_while_it_ran(note_folder):
    note_store.save_note("testuser", "task-1", "<p>v1</p>", source="import", file_name="note.html")
    tasks = MagicMock()
    tasks.create_task.return_value = SimpleNamespace(id="gen-html")
    background = MagicMock()
    background.add_task.side_effect = lambda fn, *args, **kwargs: fn(*args, **kwargs)

    def generate_html(**kwargs):
        note_store.save_note(
            "testuser", "task-1", "<p>user edit</p>", source="edit", file_name="note.html"
        )
        return "<p>generated</p>"

    patches = _note_routes_patches(note_folder, tasks)
    with (
        patches[0],
        patches[1],
        patches[2],
        patches[3],
        patches[4],
        patches[5],
        patches[6],
        patches[7],
        patch.object(note_routes, "get_lecture_name", return_value="Lecture"),
        patch.object(note_routes, "read_transcription_file", return_value="Transcript"),
        patch.object(note_routes, "read_picture_info_from_folder", return_value=([], [])),
        patch.object(note_routes, "load_topic", return_value=None),
        patch.object(note_routes, "generate_html_note_with_poml", side_effect=generate_html),
    ):
        response = note_routes.generate_html_note_manually(
            background_tasks=background,
            task_folder="task-1",
            model="gpt-6-luna",
            provider="builtin",
            language="English",
            current_user=USER,
        )

    assert response["task_id"] == "gen-html"
    assert tasks.create_task.call_args.kwargs["result"]["note_base_version"] == 1
    result = _completed_result(tasks)
    assert result["kept_current"] is True
    assert result["message"] == KEPT_CURRENT_MESSAGE
    assert result["format"] == "html"
    assert (note_folder / "note.html").read_text(encoding="utf-8") == "<p>user edit</p>"
    assert _snapshot_contents("testuser", "task-1")[0] == ("generate", "<p>generated</p>")


@pytest.mark.asyncio
@pytest.mark.parametrize(("stored_result", "expected_calls"), [({"note_base_version": 1}, ["generate"]), ({}, ["version", "generate"])])
async def test_celery_generation_keeps_a_save_made_while_it_ran(
    note_folder, monkeypatch, stored_result, expected_calls
):
    note_store.save_note("testuser", "task-1", "# v1", source="import")
    calls: list[str] = []
    original_current = note_store.current_note_version

    def tracked_current(username: str, task_id: str) -> int:
        calls.append("version")
        return original_current(username, task_id)

    monkeypatch.setattr(note_store, "current_note_version", tracked_current)
    note_task = SimpleNamespace(id="note-task", status=TaskStatus.PENDING, result=stored_result)
    tasks = {
        "note-task": note_task,
        "slides-task": SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED),
        "recording-task": SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED),
    }
    manager = MagicMock()
    manager.get_task.side_effect = tasks.get
    manager.should_stop.return_value = False

    def generate(**kwargs):
        calls.append("generate")
        note_store.save_note("testuser", "task-1", "# user edit", source="edit")
        return "# generated"

    with (
        patch.object(processors, "task_manager", manager),
        patch("app.document_parsing.helpers.get_user_id_by_username", return_value="clerk_testuser"),
        patch.object(processors.gpt_handler, "get_endpoint_config", return_value=SimpleNamespace(endpoint_id="builtin")),
        patch.object(
            processors,
            "get_storage_info_from_tasks",
            return_value={"prefix": "users/testuser/tasks/task-1"},
        ),
        patch.object(processors, "needs_s3_download", return_value=False),
        patch.object(processors, "generate_markdown_note_from_task", side_effect=generate),
        patch.object(processors, "finish_generation"),
    ):
        await processors.generate_note_task(
            slides_task_id="slides-task",
            recording_task_id="recording-task",
            task_folder=str(note_folder),
            model="gpt-6-luna",
            username="testuser",
            note_task_id="note-task",
        )

    assert calls == expected_calls
    manager.create_task.assert_not_called()
    result = _completed_result(manager)
    assert result["kept_current"] is True
    assert result["message"] == KEPT_CURRENT_MESSAGE
    assert (note_folder / "note.md").read_text(encoding="utf-8") == "# user edit"
    assert _snapshot_contents("testuser", "task-1")[0] == ("generate", "# generated")


@pytest.mark.asyncio
async def test_wait_and_generate_records_the_base_version_on_a_new_task(note_folder):
    note_store.save_note("testuser", "task-1", "# v1", source="import")
    manager = MagicMock()
    manager.create_task.return_value = SimpleNamespace(id="note-created")
    manager.get_task.side_effect = {
        "slides-task": SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED),
        "recording-task": SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED),
    }.get
    generate = AsyncMock()
    with (
        patch.object(processors, "task_manager", manager),
        patch("app.document_parsing.helpers.get_user_id_by_username", return_value="clerk_testuser"),
        patch.object(processors, "generate_note_task", generate),
    ):
        await processors.wait_and_generate_note_task(
            slides_task_id="slides-task",
            recording_task_id="recording-task",
            task_folder=str(note_folder),
            model="gpt-6-luna",
            username="testuser",
        )

    assert manager.create_task.call_args.kwargs["result"]["note_base_version"] == 1
    generate.assert_awaited_once()


def test_retry_refreshes_note_base_version(note_folder):
    task = SimpleNamespace(
        id="note-task",
        status=TaskStatus.FAILED,
        type=TaskType.NOTE_GENERATION,
        clerk_user_id="clerk_testuser",
        short_id="26-01-19-15-30",
        original_filename="Note generation",
        result={
            "note_base_version": 1,
            "workflow": {
                "task_folder": "26-01-19-15-30",
                "slides_task_id": "slides-task",
                "recording_task_id": "recording-task",
            },
        },
    )
    tasks = {
        "note-task": task,
        "slides-task": SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED),
        "recording-task": SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED),
    }
    manager = MagicMock()
    manager.get_task.side_effect = tasks.get
    manager.transition_task.return_value = True
    with (
        patch.object(task_routes, "task_manager", manager),
        patch.object(task_routes.trash, "ensure_live_task"),
        patch("app.document_parsing.helpers.resolve_endpoint_for_dispatch", return_value="builtin"),
        patch("app.document_parsing.helpers.validate_user_model_access"),
        patch.object(task_routes, "note_base_version", return_value=5) as base_version,
        patch.object(task_routes, "dispatch_note_generation") as dispatch,
    ):
        response = task_routes.retry_task(
            task_id="note-task", model="gpt-6-luna", provider="builtin", current_user=USER
        )

    assert response == {
        "task_id": "note-task",
        "status": "pending",
        "message": "Note generation retry started with model gpt-6-luna",
    }
    base_version.assert_called_once_with("testuser", "26-01-19-15-30")
    claimed = manager.transition_task.call_args.kwargs["result"]
    assert claimed["note_base_version"] == 5
    dispatch.assert_called_once()


def test_retry_external_agent_whole_note_keeps_single_mode(note_folder):
    task = SimpleNamespace(
        id="agent-note-task",
        status=TaskStatus.FAILED,
        type=TaskType.NOTE_GENERATION,
        clerk_user_id="clerk_testuser",
        short_id="task-1",
        original_filename="Note generation",
        model="agent-model",
        result={
            "note_base_version": 1,
            "note_selection": {"model": "agent-model", "provider": "agent:codex", "mode": "single"},
            "workflow": {
                "task_folder": "task-1",
                "slides_task_id": "slides-task",
                "recording_task_id": "recording-task",
                "note_model": "agent-model",
                "note_provider": "agent:codex",
                "mode": "single",
            },
        },
    )
    tasks = {
        "agent-note-task": task,
        "slides-task": SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED),
        "recording-task": SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED),
    }
    manager = MagicMock()
    manager.get_task.side_effect = tasks.get

    def claim(task_id, from_status, to_status, *, model=None, result=None, **_kwargs):
        task.result = {**task.result, **(result or {})}
        task.status = to_status
        return True

    manager.transition_task.side_effect = claim
    needs_seen = []

    def resolve(uid, provider, model, **kwargs):
        needs_seen.append(kwargs.get("needs"))
        return "agent:codex"

    with (
        patch.object(task_routes, "task_manager", manager),
        patch.object(task_routes.trash, "ensure_live_task"),
        patch("app.document_parsing.helpers.resolve_endpoint_for_dispatch", side_effect=resolve),
        patch("app.document_parsing.helpers.validate_user_model_access"),
        patch.object(task_routes, "note_base_version", return_value=5),
        patch.object(task_routes, "dispatch_note_generation") as dispatch,
    ):
        response = task_routes.retry_task(
            task_id="agent-note-task",
            model="agent-model",
            provider="agent:codex",
            current_user=USER,
        )

    assert response["status"] == "pending"
    dispatch.assert_called_once()
    assert dispatch.call_args.kwargs["provider"] == "agent:codex"
    assert dispatch.call_args.kwargs["mode"] == "single"
    assert dispatch.call_args.kwargs["chapter_model"] == ""
    assert needs_seen and needs_seen[0].value == "chat"
    assert task.result["note_selection"] == {
        "model": "agent-model",
        "provider": "agent:codex",
        "mode": "single",
    }
    assert task.result["workflow"]["mode"] == "single"
    assert "chapter_model" not in task.result["workflow"]
    assert "chapter_provider" not in task.result["workflow"]


def test_retry_switching_to_an_endpoint_clears_the_agent_chapter_fields(note_folder):
    task = SimpleNamespace(
        id="agent-chapter-task",
        status=TaskStatus.FAILED,
        type=TaskType.NOTE_GENERATION,
        clerk_user_id="clerk_testuser",
        short_id="task-1",
        original_filename="Note generation",
        model="agent-model",
        result={
            "note_base_version": 1,
            "note_selection": {"model": "agent-model", "provider": "agent:codex", "mode": "chaptered"},
            "chapter_selection": {"model": "chapter-model", "provider": "chapter-endpoint"},
            "workflow": {
                "task_folder": "task-1",
                "slides_task_id": "slides-task",
                "recording_task_id": "recording-task",
                "note_model": "agent-model",
                "note_provider": "agent:codex",
                "mode": "chaptered",
                "chapter_model": "chapter-model",
                "chapter_provider": "chapter-endpoint",
            },
        },
    )
    tasks = {
        "agent-chapter-task": task,
        "slides-task": SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED),
        "recording-task": SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED),
    }
    manager = MagicMock()
    manager.get_task.side_effect = tasks.get

    def claim(task_id, from_status, to_status, *, model=None, result=None, **_kwargs):
        task.result = {**task.result, **(result or {})}
        task.status = to_status
        return True

    manager.transition_task.side_effect = claim
    with (
        patch.object(task_routes, "task_manager", manager),
        patch.object(task_routes.trash, "ensure_live_task"),
        patch("app.document_parsing.helpers.resolve_endpoint_for_dispatch", return_value="endpoint"),
        patch("app.document_parsing.helpers.validate_user_model_access"),
        patch.object(task_routes, "note_base_version", return_value=5),
        patch.object(task_routes, "dispatch_note_generation") as dispatch,
    ):
        task_routes.retry_task(
            task_id="agent-chapter-task",
            model="pi-model",
            provider="endpoint",
            current_user=USER,
        )

    dispatch.assert_called_once()
    assert dispatch.call_args.kwargs["provider"] == "endpoint"
    assert dispatch.call_args.kwargs["mode"] == "chaptered"
    assert dispatch.call_args.kwargs["chapter_model"] == ""
    assert dispatch.call_args.kwargs["chapter_provider"] == ""
    assert task.result["note_selection"] == {
        "model": "pi-model",
        "provider": "endpoint",
        "mode": "chaptered",
    }
    assert task.result["chapter_selection"] is None
    assert "chapter_model" not in task.result["workflow"]
    assert "chapter_provider" not in task.result["workflow"]


def test_note_base_version_maps_a_note_lock_timeout_to_503():
    with patch.object(note_routes.note_store, "current_note_version", side_effect=NamedLockTimeout("note:testuser:task-1")):
        with pytest.raises(HTTPException) as exc:
            note_routes.note_base_version("testuser", "task-1")

    assert exc.value.status_code == 503
    assert exc.value.headers == {"Retry-After": "1"}


def test_manual_generation_does_not_create_a_task_when_the_note_lock_times_out(note_folder):
    tasks = MagicMock()
    background = MagicMock()
    patches = _note_routes_patches(note_folder, tasks)
    with (
        patches[0],
        patches[1],
        patches[2],
        patches[3],
        patches[4],
        patches[5],
        patches[6],
        patches[7],
        patches[8],
        patches[9],
        patch.object(
            note_routes.note_store,
            "current_note_version",
            side_effect=NamedLockTimeout("note:testuser:task-1"),
        ),
    ):
        with pytest.raises(HTTPException) as exc:
            note_routes.generate_note_manually(
                background_tasks=background,
                task_folder="task-1",
                model="gpt-6-luna",
                provider="builtin",
                mode="single",
                current_user=USER,
            )

    assert exc.value.status_code == 503
    assert exc.value.headers == {"Retry-After": "1"}
    tasks.create_task.assert_not_called()
    background.add_task.assert_not_called()


def _outline_folder(tmp_path, monkeypatch):
    folder = tmp_path / "task-1"
    parts = folder / "note_parts"
    parts.mkdir(parents=True, exist_ok=True)
    outline = _outline()
    (parts / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
    monkeypatch.setattr(note_routes, "resolve_task_folder_or_raise", lambda username, task_folder: str(folder))
    return folder, outline


@pytest.mark.parametrize(
    ("task_result", "expected_base", "expects_current_read"),
    [
        (
            {"outline_review": {"language": "English", "provider": "builtin"}, "note_base_version": 1},
            1,
            False,
        ),
        (
            {"outline_review": {"language": "English", "provider": "builtin"}},
            7,
            True,
        ),
    ],
)
def test_outline_review_submit_uses_the_base_version_from_before_the_wait(
    tmp_path, monkeypatch, note_folder, task_result, expected_base, expects_current_read
):
    folder, outline = _outline_folder(tmp_path, monkeypatch)
    note_store.save_note("testuser", "task-1", "# v1", source="import")
    note_store.save_note("testuser", "task-1", "# user edit while waiting", source="edit")
    task = SimpleNamespace(
        id="gen-1",
        clerk_user_id="clerk_testuser",
        type=TaskType.NOTE_GENERATION,
        short_id="task-1",
        status=TaskStatus.AWAITING_OUTLINE_REVIEW,
        model="gpt-6-luna",
        result=task_result,
    )
    manager = MagicMock()
    manager.get_task.return_value = task
    manager.transition_task.return_value = True
    plan = OutlinePlan(_index(), TEXTS, outline, Usage(), reused=False)
    current_version = MagicMock(return_value=7)

    with (
        patch.object(note_routes, "task_manager", manager),
        patch.object(note_routes, "resolve_endpoint_for_dispatch", return_value="builtin"),
        patch.object(note_routes, "validate_user_model_access"),
        patch.object(note_routes, "check_negative_balance"),
        patch.object(note_routes, "build_source_index", return_value=_index()),
        patch.object(note_routes, "normalize_edited_outline", return_value=outline),
        patch.object(note_routes, "_require_chapter_endpoint"),
        patch.object(note_routes, "plan_reviewed_outline", return_value=plan),
        patch.object(note_routes, "get_lecture_name", return_value="Lecture"),
        patch.object(note_routes, "begin_generation", return_value=MagicMock()),
        patch.object(note_routes, "replace_outline_files"),
        patch.object(note_routes, "generate_chaptered_note_stream_sse", return_value=iter([])) as stream,
        patch.object(note_routes.note_store, "current_note_version", current_version),
    ):
        note_routes.submit_outline_review(
            task_folder="task-1",
            task_id="gen-1",
            outline=outline.model_dump_json(),
            model="gpt-6-luna",
            provider="builtin",
            current_user=USER,
        )

    assert stream.call_args.kwargs["base_version"] == expected_base
    if expects_current_read:
        current_version.assert_called_once_with("testuser", "task-1")
    else:
        current_version.assert_not_called()
    assert manager.transition_task.call_args.kwargs["result"] == {
        "note_selection": {"model": "gpt-6-luna", "provider": "builtin", "mode": "chaptered"},
        "outline_review": {"language": "English", "provider": "builtin"},
    }


def test_task_result_merge_keeps_note_base_version(created_test_user):
    task = task_manager.create_task(
        task_type=TaskType.NOTE_GENERATION,
        model="gpt-6-luna",
        original_filename="Note generation for merge-task",
        clerk_user_id=f"clerk_{created_test_user}",
        short_id="merge-task",
        result={"note_base_version": 1},
    )
    try:
        assert task_manager.transition_task(
            task.id,
            TaskStatus.PENDING,
            TaskStatus.PROCESSING,
            progress=10,
            result={"note_selection": {"model": "gpt-6-luna", "provider": "builtin"}},
        )
        loaded = task_manager.get_task(task.id)
        assert loaded.result["note_base_version"] == 1
        assert loaded.result["note_selection"] == {"model": "gpt-6-luna", "provider": "builtin"}

        assert task_manager.update_task_status(task.id, TaskStatus.PROCESSING, progress=20, result={"char_count": 3})
        loaded = task_manager.get_task(task.id)
        assert loaded.result["note_base_version"] == 1
        assert loaded.result["char_count"] == 3
    finally:
        with Session(engine) as session:
            job = session.get(TaskJob, task.id)
            if job:
                session.delete(job)
            session.commit()


@pytest.mark.parametrize(
    ("headings", "expected"),
    [("", None), ("   ", None), ('["Intro", "Graphs"]', ["Intro", "Graphs"])],
)
def test_chapter_regeneration_passes_the_editor_headings(tmp_path, monkeypatch, headings, expected):
    folder, outline = _outline_folder(tmp_path, monkeypatch)
    target = outline.chapters[1]
    with (
        patch.object(note_routes, "resolve_chapter", return_value=target) as resolve,
        patch.object(
            note_routes.note_store,
            "read_current_note",
            return_value=note_store.CurrentNote(file_name="note.md", content="# Saved note", version=3),
        ),
        patch.object(note_routes, "resolve_endpoint_for_dispatch", return_value="builtin"),
        patch.object(note_routes, "validate_user_model_access"),
        patch.object(note_routes, "check_negative_balance"),
        patch.object(note_routes, "regenerate_chapter_stream_sse", return_value=iter([])) as stream,
    ):
        response = note_routes.regenerate_note_chapter(
            task_folder="task-1",
            chapter_title="Graphs",
            chapter_index=2,
            headings=headings,
            model="gpt-6-luna",
            language="English",
            provider="builtin",
            current_user=USER,
        )

    resolve.assert_called_once()
    assert resolve.call_args.args[0].model_dump() == outline.model_dump()
    assert resolve.call_args.args[1:] == (str(folder), "Graphs", 2, expected)
    assert resolve.call_args.kwargs == {"note_markdown": "# Saved note"}
    assert stream.call_args.kwargs["chapter"] is target
    assert response.headers["X-Task-Id"] == stream.call_args.kwargs["task_id"]


@pytest.mark.parametrize("headings", ["not json", '{"a": 1}', '["Intro", 3]'])
def test_chapter_regeneration_rejects_malformed_headings_before_any_model_call(tmp_path, monkeypatch, headings):
    _outline_folder(tmp_path, monkeypatch)
    with (
        patch.object(note_routes, "resolve_chapter") as resolve,
        patch.object(note_routes, "resolve_endpoint_for_dispatch") as endpoint,
        patch.object(note_routes, "regenerate_chapter_stream_sse") as stream,
    ):
        with pytest.raises(HTTPException) as exc:
            note_routes.regenerate_note_chapter(
                task_folder="task-1",
                chapter_title="Graphs",
                chapter_index=2,
                headings=headings,
                model="gpt-6-luna",
                language="English",
                provider="builtin",
                current_user=USER,
            )

    assert exc.value.status_code == 422
    resolve.assert_not_called()
    endpoint.assert_not_called()
    stream.assert_not_called()


def test_chapter_regeneration_404s_on_a_mismatched_heading_before_any_model_call(tmp_path, monkeypatch):
    _outline_folder(tmp_path, monkeypatch)
    with (
        patch.object(note_routes.note_store, "read_current_note", return_value=None),
        patch.object(note_routes, "resolve_endpoint_for_dispatch") as endpoint,
        patch.object(note_routes, "validate_user_model_access") as validate,
        patch.object(note_routes, "check_negative_balance") as balance,
        patch.object(note_routes, "regenerate_chapter_stream_sse") as stream,
    ):
        with pytest.raises(HTTPException) as exc:
            note_routes.regenerate_note_chapter(
                task_folder="task-1",
                chapter_title="Inserted",
                chapter_index=1,
                headings='["Inserted"]',
                model="gpt-6-luna",
                language="English",
                provider="builtin",
                current_user=USER,
            )

    assert exc.value.status_code == 404
    assert exc.value.detail == (
        "This heading does not match a generated chapter of this note, so nothing was regenerated."
    )
    endpoint.assert_not_called()
    validate.assert_not_called()
    balance.assert_not_called()
    stream.assert_not_called()


def _three_chapter_outline() -> Outline:
    base = _outline()
    titles = ["Intro", "Graphs", "Trees"]
    chapters = [
        base.chapters[min(i, len(base.chapters) - 1)].model_copy(update={"id": i + 1, "title": title})
        for i, title in enumerate(titles)
    ]
    return base.model_copy(update={"chapters": chapters})


def test_chapter_regeneration_404s_when_a_new_heading_sits_where_a_chapter_was_demoted(tmp_path, monkeypatch):
    folder, _ = _outline_folder(tmp_path, monkeypatch)
    outline = _three_chapter_outline()
    parts = folder / "note_parts"
    (parts / "outline.json").write_text(outline.model_dump_json(), encoding="utf-8")
    bodies = {
        1: "intro opening words about search algorithms",
        2: "graph traversal breadth first search frontier",
        3: "rooted tree parent child traversal",
    }
    for cid, body in bodies.items():
        (parts / f"ch_{cid:02d}.md").write_text(
            f"## {outline.chapters[cid - 1].title}\n\n{body}", encoding="utf-8"
        )
    markdown = (
        "# CS1-L1-Search\n\n"
        "## Intro\n\nintro opening words about search algorithms\n\n"
        "### Graphs\n\ngraph traversal breadth first search frontier\n\n"
        "## My examples\n\nmy own worked examples with hand drawn sketches\n\n"
        "## Trees\n\nrooted tree parent child traversal\n"
    )
    with (
        patch.object(
            note_routes.note_store,
            "read_current_note",
            return_value=note_store.CurrentNote(file_name="note.md", content=markdown, version=4),
        ),
        patch.object(note_routes, "resolve_endpoint_for_dispatch") as endpoint,
        patch.object(note_routes, "validate_user_model_access") as validate,
        patch.object(note_routes, "check_negative_balance") as balance,
        patch.object(note_routes, "regenerate_chapter_stream_sse") as stream,
    ):
        with pytest.raises(HTTPException) as exc:
            note_routes.regenerate_note_chapter(
                task_folder="task-1",
                chapter_title="My examples",
                chapter_index=2,
                headings='["Intro", "My examples", "Trees"]',
                model="gpt-6-luna",
                language="English",
                provider="builtin",
                current_user=USER,
            )

    assert exc.value.status_code == 404
    endpoint.assert_not_called()
    validate.assert_not_called()
    balance.assert_not_called()
    stream.assert_not_called()


def test_chapter_regeneration_maps_a_note_lock_timeout_to_503(tmp_path, monkeypatch):
    _outline_folder(tmp_path, monkeypatch)
    with (
        patch.object(
            note_routes.note_store,
            "read_current_note",
            side_effect=NamedLockTimeout("note:testuser:task-1"),
        ),
        patch.object(note_routes, "resolve_endpoint_for_dispatch") as endpoint,
        patch.object(note_routes, "regenerate_chapter_stream_sse") as stream,
    ):
        with pytest.raises(HTTPException) as exc:
            note_routes.regenerate_note_chapter(
                task_folder="task-1",
                chapter_title="Intro",
                chapter_index=1,
                headings='["Intro", "Graphs"]',
                model="gpt-6-luna",
                language="English",
                provider="builtin",
                current_user=USER,
            )

    assert exc.value.status_code == 503
    assert exc.value.headers == {"Retry-After": "1"}
    endpoint.assert_not_called()
    stream.assert_not_called()
