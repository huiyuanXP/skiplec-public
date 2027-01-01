"""Shared writer-pair resolution for note steps, enrichment and chapter rewrites."""

import pytest
from fastapi import HTTPException

from app.auth.dependencies import CurrentUser
from app.document_parsing import helpers
from app.gateway.capabilities import Capability
from app.llm import model_defaults_service
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.llm.model_defaults_service import ResolvedModelDefault

USER = CurrentUser("clerk_writer_choice", "writer_choice_user", "user")


def _endpoint(endpoint_id: str, default_model: str = "") -> EndpointRuntimeConfig:
    return EndpointRuntimeConfig(
        endpoint_id=endpoint_id,
        display_name=endpoint_id,
        driver="openai_chat",
        base_url="https://example.test/v1",
        models_url="",
        api_key="test-key",
        default_model=default_model,
        model_ids=[default_model] if default_model else [],
        is_active=True,
    )


def _resolve(monkeypatch, selections, *, model=None, provider=None, needs=Capability.CHAT, legacy=""):
    monkeypatch.setattr(helpers, "saved_writer_selections", lambda short_id, clerk: list(selections))
    return helpers.writer_choice(USER, "note", model, provider, needs=needs, legacy_model=legacy)


def test_writer_choice_returns_an_explicit_pair_unchanged(monkeypatch):
    result = _resolve(monkeypatch, [("saved", "endpoint-b")], model="chosen", provider="endpoint-c")
    assert result == ("chosen", "endpoint-c")


def test_writer_choice_model_only_takes_the_newest_matching_source(monkeypatch):
    selections = [("other", "endpoint-c"), ("shared", "endpoint-b"), ("shared", "endpoint-a")]
    assert _resolve(monkeypatch, selections, model="shared") == ("shared", "endpoint-b")
    assert _resolve(monkeypatch, selections, model="missing") == ("missing", "")


def test_writer_choice_model_only_skips_external_agents_for_tools(monkeypatch):
    selections = [("shared", "agent:codex"), ("shared", "endpoint-b")]
    assert _resolve(monkeypatch, selections, model="shared", needs=Capability.TOOLS) == (
        "shared",
        "endpoint-b",
    )
    assert _resolve(monkeypatch, selections, model="shared", needs=Capability.CHAT) == (
        "shared",
        "agent:codex",
    )


def test_writer_choice_takes_the_newest_pair_that_serves_tools(monkeypatch):
    selections = [("agent-model", "agent:codex"), ("shared", "endpoint-b")]
    assert _resolve(monkeypatch, selections, needs=Capability.TOOLS) == ("shared", "endpoint-b")


def test_writer_choice_uses_the_model_default_without_a_writer_or_legacy_model(monkeypatch):
    monkeypatch.setattr(helpers, "saved_writer_selections", lambda short_id, clerk: [])
    seen = {}

    def default(clerk_user_id, username, purpose, *, role):
        seen.update(clerk_user_id=clerk_user_id, username=username, purpose=purpose, role=role)
        return ResolvedModelDefault("builtin", "default-model", "fallback")

    monkeypatch.setattr(model_defaults_service, "require_model_default", default)
    assert helpers.writer_choice(USER, "note", None, None, needs=Capability.TOOLS) == (
        "default-model",
        "builtin",
    )
    assert seen == {
        "clerk_user_id": USER.clerk_user_id,
        "username": USER.username,
        "purpose": "note_generation",
        "role": "user",
    }


def test_writer_choice_uses_the_legacy_run_model_without_writer_tasks(monkeypatch):
    assert _resolve(monkeypatch, [], legacy="legacy-model") == ("legacy-model", "")


def test_writer_choice_prefers_writer_tasks_over_the_legacy_run_model(monkeypatch):
    assert _resolve(
        monkeypatch, [("saved", "endpoint-b")], needs=Capability.TOOLS, legacy="legacy-model"
    ) == ("saved", "endpoint-b")


def test_writer_choice_provider_only_agent_takes_its_last_model_or_asks_for_one(monkeypatch):
    assert _resolve(
        monkeypatch, [("agent-model", "agent:codex")], provider="agent:codex"
    ) == ("agent-model", "agent:codex")
    with pytest.raises(HTTPException) as refused:
        _resolve(monkeypatch, [], provider="agent:codex")
    assert refused.value.status_code == 422
    assert refused.value.detail == "Choose a model for Agent Provider 'agent:codex'."


def test_writer_choice_provider_only_endpoint_takes_its_last_model_or_default(monkeypatch):
    monkeypatch.setattr(helpers, "list_endpoint_configs", lambda clerk: [_endpoint("endpoint-a", "default-model")])
    assert _resolve(
        monkeypatch, [("saved-model", "endpoint-a")], provider="endpoint-a"
    ) == ("saved-model", "endpoint-a")
    assert _resolve(monkeypatch, [], provider="endpoint-a") == ("default-model", "endpoint-a")
