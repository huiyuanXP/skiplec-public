"""Purpose registry: plugin registration, ordering and conflicts."""

from __future__ import annotations

import pytest

from app.llm.purpose_registry import (
    PurposeDefinition,
    get_purpose,
    list_purposes,
    register_purpose,
    unregister_purpose,
)


def test_kernel_purposes_are_registered_with_their_model_rule():
    assert get_purpose("chat") == PurposeDefinition("chat", needs="tools")
    assert get_purpose("note_generation") == PurposeDefinition(
        "note_generation", platform_note_models=True
    )
    assert get_purpose("translation") == PurposeDefinition("translation")
    assert get_purpose("knowledge_suggestion") == PurposeDefinition(
        "knowledge_suggestion",
        platform_note_models=True,
        fallback_purpose="note_generation",
        reasoning_effort="low",
    )
    assert get_purpose("unknown_purpose") is None


def test_plugin_purpose_registers_once_and_keeps_registration_order():
    first = PurposeDefinition("plugin_order_a")
    second = PurposeDefinition("plugin_order_b", platform_note_models=True)
    try:
        register_purpose(first)
        register_purpose(first)
        register_purpose(second)

        listed = list_purposes()
        assert listed[-2:] == [first, second]
        assert get_purpose("plugin_order_a") == first

        unregister_purpose("plugin_order_a")
        unregister_purpose("plugin_order_a")
        assert get_purpose("plugin_order_a") is None
        assert get_purpose("plugin_order_b") == second
    finally:
        unregister_purpose("plugin_order_a")
        unregister_purpose("plugin_order_b")


def test_same_id_with_a_different_definition_is_rejected():
    with pytest.raises(ValueError, match="already registered"):
        register_purpose(PurposeDefinition("note_generation", platform_note_models=False))

    try:
        register_purpose(PurposeDefinition("plugin_conflict"))
        with pytest.raises(ValueError, match="already registered"):
            register_purpose(PurposeDefinition("plugin_conflict", platform_note_models=True))
        assert get_purpose("plugin_conflict") == PurposeDefinition("plugin_conflict")
    finally:
        unregister_purpose("plugin_conflict")


@pytest.mark.parametrize(
    "purpose_id",
    ["", "Chat", "1chat", "_chat", "chat-purpose", "chat.purpose", "a" * 33],
)
def test_invalid_purpose_ids_are_rejected(purpose_id):
    with pytest.raises(ValueError, match="Invalid purpose id"):
        register_purpose(PurposeDefinition(purpose_id))
    assert get_purpose(purpose_id) is None
