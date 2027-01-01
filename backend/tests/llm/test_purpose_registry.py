"""Purpose registry: plugin registration, ordering and conflicts."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app.llm.purpose_registry import (
    PurposeDefinition,
    get_purpose,
    list_purposes,
    register_purpose,
    unregister_purpose,
)

_CATALOG_SCRIPT = """
import dataclasses
import json

from app import operation_catalog  # noqa: F401
from app.llm.purpose_registry import list_purposes

before = [dataclasses.asdict(item) for item in list_purposes()]
import app.main  # noqa: F401
after = [dataclasses.asdict(item) for item in list_purposes()]
print("CATALOG=" + json.dumps({"before": before, "after": after}))
"""


def test_kernel_purposes_are_registered_with_their_model_rule():
    assert get_purpose("chat") == PurposeDefinition("chat", needs="session")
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


def test_worker_and_api_share_the_purpose_catalog():
    backend = Path(__file__).resolve().parents[2]
    environment = os.environ.copy()
    existing = environment.get("PYTHONPATH")
    environment["PYTHONPATH"] = f"{backend}{os.pathsep}{existing}" if existing else str(backend)
    result = subprocess.run(
        [sys.executable, "-u", "-c", _CATALOG_SCRIPT],
        cwd=backend,
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    line = next(line for line in result.stdout.splitlines() if line.startswith("CATALOG="))
    data = json.loads(line.removeprefix("CATALOG="))
    before = {item["purpose_id"]: item for item in data["before"]}
    kernel_after = {item["purpose_id"]: item for item in data["after"] if not item["plugin"]}

    assert {"cheatsheet", "vibe_study"} <= before.keys()
    assert before["cheatsheet"]["platform_note_models"]
    assert before["vibe_study"]["needs"] == "session"
    assert before == kernel_after
