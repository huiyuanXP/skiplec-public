"""Smoke test for the test-only sample plugin's activation and removal."""

from __future__ import annotations

from typing import Any

import pytest

from app.kernel import plugin_document_operations, plugin_registry, recipes, validation
from app.kernel.operations import describe_operations
from app.llm import purpose_registry as purposes

PUBLIC_TOOLS = (
    "lookup",
    "list_cards",
    "sneaky_write",
    "save_card",
    "boom",
    "refuse",
    "summarize",
    "discuss",
)
JOBS = ("digest", "build")
HOST_ONLY_TOOLS = ("check_card", "on_event", "save_answer", "outline_step", "polish_step")
EVENTS = (
    "note.trashed",
    "note.restored",
    "note.purged",
    "knowledge.merged",
    "knowledge.deleted",
    "course.deleted",
    "account.purged",
    "plugin.enabled",
    "plugin.disabled",
)


def _registries() -> dict[str, Any]:
    return {
        "operations": describe_operations(),
        "purposes": purposes.list_purposes(),
        "recipes": dict(recipes._recipes),
        "goals": dict(recipes._goals),
        "validators": dict(validation._registry),
        "documents": dict(plugin_document_operations._document_types),
        "plugins": plugin_registry.list_plugins(),
    }


def test_sample_plugin_registers_and_removes_every_contribution(request: pytest.FixtureRequest) -> None:
    before = _registries()
    host = request.getfixturevalue("plugin_host")
    after = _registries()

    before_names = {op["name"] for op in before["operations"]}
    added = {op["name"]: op for op in after["operations"] if op["name"] not in before_names}
    sync_names = {f"sample-kit.{tool}" for tool in PUBLIC_TOOLS}
    job_names = {f"sample-kit.{task}" for task in JOBS}
    assert set(added) == sync_names | job_names
    for name in sync_names | job_names:
        assert added[name]["plugin"] == "sample-kit"
        assert added[name]["mode"] == ("sync" if name in sync_names else "job")
    for tool in HOST_ONLY_TOOLS:
        assert f"sample-kit.{tool}" not in added

    summary = purposes.get_purpose("sample_summary")
    assert summary is not None
    assert (summary.plugin, summary.usage_label, summary.fallback_purpose) == (
        "sample-kit",
        {"en": "Sample summary", "zh": "示例摘要"},
        "note_generation",
    )
    chat = purposes.get_purpose("sample_chat")
    assert chat is not None
    assert (chat.plugin, chat.tools, chat.on_finish, chat.needs, chat.fallback_purpose) == (
        "sample-kit",
        ("sample-kit.lookup",),
        "save_answer",
        "tools",
        "note_generation",
    )

    recipe = recipes.get_recipe("sample-kit.outline")
    assert recipe is not None and recipe.plugin == "sample-kit"
    assert [(step.name, step.produces) for step in recipe.steps] == [
        ("outline", "sample.outline"),
        ("polish", "sample.final"),
    ]
    goal = recipes.get_goal("sample-kit.outline")
    assert goal is not None
    assert (goal.plugin, goal.recipe, goal.target, goal.sources) == (
        "sample-kit",
        "sample-kit.outline",
        "sample.final",
        ("sample.input",),
    )

    kind = "plugin.sample-kit.cards"
    schema = plugin_document_operations._document_types[kind]
    assert schema is not None
    assert schema.is_valid({"front": "ok"})
    assert not schema.is_valid({"front": 1})
    assert validation.validator_for(kind) is not None

    info = plugin_registry.get_plugin("sample-kit")
    assert info is not None
    assert info.events == {event: "on_event" for event in EVENTS}

    host.stop()
    assert plugin_registry.get_plugin("sample-kit") is None
    assert _registries() == before
