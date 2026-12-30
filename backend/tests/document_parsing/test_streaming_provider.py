"""Provider resolution behavior for streamed note generation."""

from types import SimpleNamespace
from unittest.mock import patch

import pytest


@pytest.mark.parametrize("generator_name", ["generate_note_stream_sse", "generate_note_stream_v2_sse"])
def test_streamed_note_resolves_dynamic_provider_for_local_user(generator_name):
    """Streaming should pass the stored provider id and the account to the gateway."""
    provider_config = SimpleNamespace(
        endpoint_id="builtin",
        driver="openai_chat",
        api_key="configured-key",
        base_url="http://host.docker.internal:8317/v1",
    )

    with (
        patch(
            "app.llm.gpt_handler.gpt_handler.get_endpoint_config",
            return_value=provider_config,
        ) as get_endpoint_config,
        patch(
            "app.document_parsing.streaming.generate_markdown_note_stream",
            return_value=iter(["[ERROR]: stop after provider assertion"]),
        ) as generate_stream,
        patch("app.document_parsing.streaming.task_manager"),
    ):
        from app.document_parsing import streaming

        messages = list(
            getattr(streaming, generator_name)(base_version=0,
                task_folder="/data/local/task-folder",
                model="claude-opus-4-6-thinking",
                language="中文",
                max_tokens=128000,
                provider="apiproxy",
                task_id="note-task",
                username="local",
                clerk_user_id="clerk_local",
            )
        )

    assert any("stop after provider assertion" in message for message in messages)
    get_endpoint_config.assert_called_once_with("clerk_local", "apiproxy", "claude-opus-4-6-thinking")
    generate_stream.assert_called_once_with(
        task_folder="/data/local/task-folder",
        model="claude-opus-4-6-thinking",
        language="中文",
        max_tokens=128000,
        provider="builtin",
        clerk_user_id="clerk_local",
        task_id="note-task",
    )
