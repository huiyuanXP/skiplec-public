"""A generated note completes its task only when it was stored."""

from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.document_parsing.task_service import TaskStatus
from app.notes.note_store import SavedNote


async def _generate(save_result, prefix: str = "users/local/tasks/folder/"):
    note_task = SimpleNamespace(id="note-task", status=TaskStatus.PENDING)
    slides_task = SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED)
    recording_task = SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED)
    tasks = {t.id: t for t in (note_task, slides_task, recording_task)}
    task_mgr = MagicMock()
    task_mgr.get_task.side_effect = tasks.get
    task_mgr.should_stop.return_value = False
    save_note = MagicMock()
    if isinstance(save_result, Exception):
        save_note.side_effect = save_result
    else:
        save_note.return_value = SavedNote(
            version=2, file_name="note.md", saved_at=datetime(2026, 11, 1)
        )

    with (
        patch("app.document_parsing.processors.task_manager", task_mgr),
        patch("app.document_parsing.helpers.get_user_id_by_username", return_value="clerk_local"),
        patch(
            "app.llm.gpt_handler.gpt_handler.get_endpoint_config",
            return_value=SimpleNamespace(endpoint_id="builtin", driver="openai_chat", api_key="k", base_url="http://x"),
        ),
        patch(
            "app.document_parsing.processors.get_storage_info_from_tasks",
            return_value={"bucket": "b", "prefix": prefix},
        ),
        patch("app.document_parsing.processors.needs_s3_download", return_value=False),
        patch(
            "app.document_parsing.processors.generate_markdown_note_from_task",
            return_value="# Note",
        ),
        patch("app.document_parsing.processors.note_store.save_note", save_note),
        patch("app.notes.search_index.sync_projection"),
    ):
        from app.document_parsing.processors import generate_note_task

        error = None
        try:
            await generate_note_task(
                slides_task_id="slides-task",
                recording_task_id="recording-task",
                task_folder="/data/local/task-folder",
                model="m",
                username="local",
                note_task_id="note-task",
                provider="builtin",
            )
        except Exception as exc:  # the Celery wrapper turns this into a FAILED task
            error = exc
    return error, task_mgr, save_note


@pytest.mark.asyncio
@pytest.mark.parametrize("save_result", [RuntimeError("storage write failed"), ConnectionError("S3 unreachable")])
async def test_a_note_that_could_not_be_stored_is_not_completed(save_result):
    error, task_mgr, _save = await _generate(save_result)

    assert error is not None
    assert "upload" in str(error).lower()
    statuses = [call.args[1] for call in task_mgr.update_task_status.call_args_list]
    assert TaskStatus.COMPLETED not in statuses


@pytest.mark.asyncio
async def test_a_stored_note_completes_the_task():
    error, task_mgr, save_note = await _generate(True)

    assert error is None
    save_note.assert_called_once_with(
        "local",
        "folder",
        "# Note",
        source="generate",
        file_name="note.md",
        resume_from_version=0,
        remove_file_names=(),
        before_replace=None,
        language="中文",
    )
    statuses = [call.args[1] for call in task_mgr.update_task_status.call_args_list]
    assert statuses[-1] == TaskStatus.COMPLETED


@pytest.mark.asyncio
async def test_a_generated_note_with_an_unowned_storage_key_is_not_completed():
    error, task_mgr, save_note = await _generate(True, prefix="legacy/folder/")

    assert error is not None
    save_note.assert_not_called()
    statuses = [call.args[1] for call in task_mgr.update_task_status.call_args_list]
    assert TaskStatus.COMPLETED not in statuses
