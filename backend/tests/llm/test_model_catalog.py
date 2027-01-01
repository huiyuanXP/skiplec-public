"""Unified model catalog: source ordering, availability codes, capability blocks and checks."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    AgentProfileRow,
    AgentProviderSettingsRow,
    LLMProviderConfig,
    PurposeDefaultRow,
)
from app.llm import agent_provider_registry, url_security
from app.llm.daemon_client import AgentProviderError
from app.llm.model_catalog import load_model_catalog
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

_USER_IDS = (UNIFIED_TEST_USER_CLERK_ID, settings.LOCAL_USER_CLERK_ID)


def _clear_user_rows() -> None:
    with Session(engine) as session:
        for model in (
            PurposeDefaultRow,
            AgentProfileRow,
            AgentProviderSettingsRow,
            LLMProviderConfig,
        ):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(_USER_IDS))):
                session.delete(row)
        session.commit()


@pytest.fixture(autouse=True)
def clean_catalog_rows():
    _clear_user_rows()
    yield
    _clear_user_rows()


@pytest.fixture(autouse=True)
def local_url_policy(monkeypatch):
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=True))


@pytest.fixture(autouse=True)
def no_daemon_catalog(monkeypatch):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: [])


def _create_endpoint(
    client,
    endpoint_id,
    *,
    models=("m1",),
    api_key="sk-secret-abcd1234",
    enabled=True,
):
    created = client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": endpoint_id,
            "display_name": endpoint_id.title(),
            "driver": "openai_chat",
            "base_url": "https://api.example.com/v1",
            "models_url": "",
            "api_key": api_key,
            "default_model": models[0],
            "model_ids": list(models),
            "is_active": False,
        },
    )
    assert created.status_code == 200, created.text
    if not enabled:
        disabled = client.post(
            f"/api/config/endpoints/{endpoint_id}/enabled", json={"enabled": False}
        )
        assert disabled.status_code == 200, disabled.text
    return created.json()


def _catalog(client) -> dict:
    response = client.get("/api/settings/model-catalog")
    assert response.status_code == 200, response.text
    return response.json()


def _source(catalog: dict, source: str) -> dict:
    return next(item for item in catalog["sources"] if item["source"] == source)


def _claude_catalog(*, model="claude-opus-5-6", sessions: bool | None = True):
    capabilities = {"images": True, "structured_output": "native", "streaming": True}
    if sessions is not None:
        capabilities["sessions"] = sessions
    return [
        {
            "id": "claude",
            "label": "Claude Code",
            "extends": "claude",
            "models": [
                {
                    "id": model,
                    "label": "Opus",
                    "thinking_options": [{"id": "high", "label": "High"}],
                }
            ],
            "modes": [],
            "thinking_options": [{"id": "low", "label": "Low"}],
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": capabilities,
        }
    ]


def _register_tool_purpose(purpose_id: str = "test_tools_only"):
    from app.llm.purpose_registry import PurposeDefinition, register_purpose

    register_purpose(PurposeDefinition(purpose_id, needs="tools"))


def test_same_model_on_two_endpoints_stays_separate_and_default_endpoint_comes_first(
    unified_authenticated_client,
):
    client = unified_authenticated_client
    _create_endpoint(client, "first", models=("shared",))
    _create_endpoint(client, "second", models=("shared",))
    activated = client.post("/api/config/endpoints/second/activate")
    assert activated.status_code == 200, activated.text

    catalog = _catalog(client)

    assert catalog["sources"][0]["source"] == "second"
    assert catalog["sources"][0]["is_default"] is True
    endpoint_sources = [
        source for source in catalog["sources"] if source["kind"] == "endpoint"
    ]
    assert [source["source"] for source in endpoint_sources[:2]] == ["second", "first"]
    for source in endpoint_sources[:2]:
        assert [model["id"] for model in source["models"]] == ["shared"]


def test_unreachable_daemon_keeps_builtin_agent_provider_with_its_reason(
    unified_authenticated_client, monkeypatch
):
    reason = "The Skiplec daemon is not running at /tmp/skiplec.sock."

    def offline():
        raise AgentProviderError("provider_unavailable", reason)

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", offline)

    source = _source(_catalog(unified_authenticated_client), "agent:claude")

    assert source["provider_id"] == "claude"
    assert source["endpoint_id"] == ""
    assert source["kind"] == "agent"
    assert source["usable"] is False
    assert source["code"] == "provider_unavailable"
    assert source["reason"] == reason


def test_available_external_provider_allows_session_purposes_and_blocks_tools(
    unified_authenticated_client, monkeypatch
):
    from app.llm.purpose_registry import unregister_purpose

    _register_tool_purpose()
    try:
        monkeypatch.setattr(
            agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog()
        )

        source = _source(_catalog(unified_authenticated_client), "agent:claude")
        model = source["models"][0]

        assert source["usable"] is True
        assert model["blocked"]["test_tools_only"]["code"] == "tools_unsupported"
        assert "chat" not in model["blocked"]
        assert "vibe_study" not in model["blocked"]
        assert "note_generation" not in model["blocked"]
    finally:
        unregister_purpose("test_tools_only")


def test_external_provider_without_sessions_blocks_conversation_purposes_only(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(
        agent_provider_registry,
        "_load_daemon_catalog",
        lambda: _claude_catalog(sessions=None),
    )

    source = _source(_catalog(unified_authenticated_client), "agent:claude")
    model = source["models"][0]

    assert source["usable"] is True
    assert model["blocked"]["chat"]["code"] == "sessions_unsupported"
    assert model["blocked"]["vibe_study"]["code"] == "sessions_unsupported"
    assert "newer Skiplec daemon" in model["blocked"]["chat"]["reason"]
    assert "restart the daemon" in model["blocked"]["chat"]["reason"]
    assert "note_generation" not in model["blocked"]


def test_endpoint_sources_treat_session_like_tools(unified_authenticated_client):
    from app.gateway.capabilities import Capability, require_capability
    from app.gateway.errors import CapabilityMismatchError
    from app.llm.purpose_registry import unregister_purpose

    _register_tool_purpose()
    try:
        _create_endpoint(unified_authenticated_client, "mine", models=("m1",))

        source = _source(_catalog(unified_authenticated_client), "mine")
        model = source["models"][0]
        assert "chat" not in model["blocked"]
        assert "vibe_study" not in model["blocked"]
        assert "test_tools_only" not in model["blocked"]

        for capability in (Capability.SESSION, Capability.TOOLS):
            with pytest.raises(CapabilityMismatchError):
                require_capability(
                    capability,
                    protocol="openai_chat",
                    driver="openai_chat",
                    model="m1",
                    provider_id="mine",
                )
    finally:
        unregister_purpose("test_tools_only")


def test_disabled_and_keyless_endpoints_report_their_codes(unified_authenticated_client):
    client = unified_authenticated_client
    _create_endpoint(client, "disabled", enabled=False)
    _create_endpoint(client, "nokey", api_key="")

    catalog = _catalog(client)

    disabled = _source(catalog, "disabled")
    assert disabled["usable"] is False
    assert disabled["code"] == "endpoint_disabled"
    nokey = _source(catalog, "nokey")
    assert nokey["usable"] is False
    assert nokey["code"] == "endpoint_key_missing"


def test_keyless_default_endpoint_is_endpoint_key_missing(unified_authenticated_client):
    client = unified_authenticated_client
    _create_endpoint(client, "empty", api_key="")
    activated = client.post("/api/config/endpoints/empty/activate")
    assert activated.status_code == 200, activated.text

    empty = _source(_catalog(client), "empty")

    assert empty["is_default"] is True
    assert empty["usable"] is False
    assert empty["code"] == "endpoint_key_missing"


def test_changing_the_default_endpoint_keeps_each_source_usable(unified_authenticated_client):
    client = unified_authenticated_client
    _create_endpoint(client, "first", models=("m1",))
    _create_endpoint(client, "keyless", api_key="")

    assert client.post("/api/config/endpoints/first/activate").status_code == 200
    before = {item["source"]: item["usable"] for item in _catalog(client)["sources"]}
    assert client.post("/api/config/endpoints/keyless/activate").status_code == 200
    catalog = _catalog(client)
    after = {item["source"]: item["usable"] for item in catalog["sources"]}

    assert after == before
    assert _source(catalog, "first")["usable"] is True
    assert _source(catalog, "keyless")["usable"] is False
    assert _source(catalog, "keyless")["code"] == "endpoint_key_missing"


def test_text_only_model_blocks_slide_parsing_as_vision_unsupported(
    unified_authenticated_client,
):
    _create_endpoint(unified_authenticated_client, "text", models=("gpt-3.5-turbo",))

    source = _source(_catalog(unified_authenticated_client), "text")
    model = source["models"][0]

    assert model["blocked"]["slide_parsing"]["code"] == "vision_unsupported"
    assert model["blocked"]["lecture_parsing"]["code"] == "vision_unsupported"


def test_check_reports_a_hidden_model_as_model_unavailable(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(
        agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog()
    )
    updated = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude",
        json={"hidden_models": ["claude-opus-5-6"]},
    )
    assert updated.status_code == 200, updated.text

    catalog = load_model_catalog(settings.LOCAL_USER_CLERK_ID)

    block = catalog.check("note_generation", "agent:claude", "claude-opus-5-6")
    assert block is not None
    assert block.code == "model_unavailable"
