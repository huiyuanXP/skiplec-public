"""Only claude-* models receive a reasoning effort."""

from unittest.mock import MagicMock, patch

import pytest

from app.kernel import recipe_runner

REPLY = {"choices": [{"message": {"content": "{}"}}], "usage": {}}


@pytest.mark.parametrize(("model", "expected"), [("claude-opus-5-5", "medium"), ("x-test-2", None)])
def test_note_generation_calls_send_effort_only_to_claude_models(model, expected):
    service = MagicMock()
    service.generate_response.return_value = REPLY
    with patch.object(recipe_runner.gpt_handler, "generate_response", service.generate_response):
        recipe_runner.complete(
            [{"role": "user", "content": "hi"}], model, "medium", clerk_user_id="clerk_testuser", endpoint="claude"
        )

    assert service.generate_response.call_args.kwargs.get("reasoning_effort") == expected
