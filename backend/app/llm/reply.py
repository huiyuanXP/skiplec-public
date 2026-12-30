"""Classify Chat Completions replies that cannot be stored as finished results."""

from collections.abc import Mapping
from typing import Any

TRUNCATED = "Reply truncated (length)"
REFUSED = "Model refusal"
MODEL_ERROR = "The model returned an error"
NO_REPLY = "The model returned no message"


def reply_problem(response: Mapping[str, Any]) -> str | None:
    """Why a Chat Completions shaped response cannot be stored as a finished result, or None."""
    if response.get("error") is not None:
        return MODEL_ERROR
    choices = response.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        return NO_REPLY
    choice = choices[0]
    if choice.get("error") is not None or choice.get("finish_reason") == "error":
        return MODEL_ERROR
    finish_reason = choice.get("finish_reason")
    if finish_reason in {"length", "max_tokens"}:
        return TRUNCATED
    message = choice.get("message")
    if finish_reason in {"refusal", "content_filter"} or (
        isinstance(message, dict) and message.get("refusal")
    ):
        return REFUSED
    if not isinstance(message, dict):
        return NO_REPLY
    return None
