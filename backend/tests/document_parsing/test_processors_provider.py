"""Provider resolution behavior for background parsing processors."""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from app.document_parsing.task_service import TaskStatus


@pytest.mark.asyncio
@pytest.mark.parametrize(("provider", "model"), [("builtin", "org/model"), ("apiproxy", "claude-opus-4-6-thinking")])
async def test_automatic_note_generation_resolves_dynamic_provider_config(provider, model):
    """The note worker should call the legacy generator with the stored provider runtime."""
    note_task = SimpleNamespace(id="note-task", status=TaskStatus.PENDING)
    slides_task = SimpleNamespace(id="slides-task", status=TaskStatus.COMPLETED)
    recording_task = SimpleNamespace(id="recording-task", status=TaskStatus.COMPLETED)
    tasks = {
        note_task.id: note_task,
        slides_task.id: slides_task,
        recording_task.id: recording_task,
    }
    task_mgr = MagicMock()
    task_mgr.get_task.side_effect = tasks.get
    task_mgr.should_stop.return_value = False
    provider_config = SimpleNamespace(
        endpoint_id="builtin",
        driver="openai_chat",
        api_key="configured-key",
        base_url="http://host.docker.internal:8317/v1",
        write_note=False,
    )

    with (
        patch("app.document_parsing.processors.task_manager", task_mgr),
        patch(
            "app.document_parsing.helpers.get_user_id_by_username",
            return_value="clerk_local",
        ),
        patch(
            "app.llm.gpt_handler.gpt_handler.get_endpoint_config",
            return_value=provider_config,
        ) as get_endpoint_config,
        patch(
            "app.document_parsing.processors.get_storage_info_from_tasks",
            return_value=None,
        ),
        patch("app.document_parsing.processors.needs_s3_download", return_value=False),
        patch(
            "app.document_parsing.processors.generate_markdown_note_from_task",
            return_value="# Note",
        ) as generate_note,
        patch("app.document_parsing.processors.note_store.save_note_in_folder"),
    ):
        from app.document_parsing.processors import generate_note_task

        await generate_note_task(
            slides_task_id=slides_task.id,
            recording_task_id=recording_task.id,
            task_folder="/data/local/task-folder",
            model=model,
            username="local",
            note_task_id=note_task.id,
            provider=provider,
        )

    get_endpoint_config.assert_called_once_with("clerk_local", provider, model)
    generate_note.assert_called_once_with(
        task_folder="/data/local/task-folder",
        model=model,
        language="中文",
        max_tokens=100000,
        provider="builtin",
        clerk_user_id="clerk_local",
        write_note=False,
        task_id="note-task",
    )
