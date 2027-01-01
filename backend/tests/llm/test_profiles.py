"""Profile service and routes: CRUD, validation, editions, daemon availability and defaults links."""

from __future__ import annotations

import pytest
from sqlalchemy import text
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import (
    AgentProfileRow,
    AgentProviderSettingsRow,
    LLMProviderConfig,
    PurposeDefaultRow,
)
from app.llm import agent_provider_registry, profile_service, profile_store
from app.llm.daemon_client import AgentProviderError
from app.llm.profile_store import Profile
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID, create_user

_LOCAL_USER = settings.LOCAL_USER_CLERK_ID
_USERS = (UNIFIED_TEST_USER_CLERK_ID, _LOCAL_USER)
_OTHER_USERNAME = "profile_service_other"
_OTHER_USER = f"clerk_{_OTHER_USERNAME}"
_THINKING = [
    {"id": "low", "label": "Low"},
    {"id": "high", "label": "High"},
]
_MODEL_THINKING = [{"id": "model-low", "label": "Model Low"}]


def _clear_rows() -> None:
    with Session(engine) as session:
        for model in (
            PurposeDefaultRow,
            AgentProfileRow,
            AgentProviderSettingsRow,
            LLMProviderConfig,
        ):
            for row in session.exec(select(model).where(model.clerk_user_id.in_((*_USERS, _OTHER_USER)))):
                session.delete(row)
        session.commit()


@pytest.fixture(autouse=True)
def clean_profile_rows():
    _clear_rows()
    yield
    _clear_rows()
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM auth_users WHERE clerk_user_id = :id"), {"id": _OTHER_USER}
        )


def _catalog() -> list[dict]:
    return [
        {
            "id": "claude",
            "label": "Claude Code",
            "extends": "claude",
            "models": [
                {
                    "id": "claude-opus-5-6",
                    "label": "Opus 5.6",
                    "thinking_options": _MODEL_THINKING,
                },
                {"id": "claude-sonnet-5-6", "label": "Sonnet 5.6", "thinking_options": []},
            ],
            "modes": [{"id": "default", "label": "Default"}, {"id": "plan", "label": "Plan"}],
            "thinking_options": _THINKING,
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": {"images": True, "structured_output": "native", "streaming": True, "sessions": True},
        },
        {
            "id": "codex",
            "label": "Codex",
            "extends": "codex",
            "models": [{"id": "gpt-6-luna", "label": "GPT-6 Luna", "thinking_options": []}],
            "modes": [{"id": "read-only", "label": "Read only"}],
            "thinking_options": _THINKING,
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": {"images": True, "structured_output": "native", "streaming": True, "sessions": True},
        },
        {
            "id": "antigravity",
            "label": "Antigravity",
            "extends": "antigravity",
            "models": [],
            "modes": [{"id": "default", "label": "Default"}],
            "thinking_options": _THINKING,
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": {"images": True, "structured_output": "native", "streaming": True, "sessions": True},
        },
    ]


@pytest.fixture
def self_hosted(self_hosted_edition, monkeypatch):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", _catalog)
    return monkeypatch


def _create_endpoint(client, endpoint_id: str = "lab", model_ids=("pi-model-a", "pi-model-b")):
    response = client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": endpoint_id,
            "display_name": endpoint_id.title(),
            "driver": "openai_chat",
            "base_url": "https://api.example.com/v1",
            "models_url": "",
            "api_key": "sk-secret-abcd1234",
            "default_model": model_ids[0],
            "model_ids": list(model_ids),
            "is_active": False,
        },
    )
    assert response.status_code == 200, response.text


def _pi_payload(**overrides) -> dict:
    body = {
        "name": "Daily",
        "provider_id": "pi",
        "endpoint_id": "lab",
        "model": "pi-model-a",
    }
    body.update(overrides)
    return body


def _claude_payload(**overrides) -> dict:
    body = {
        "name": "Claude Plan",
        "provider_id": "claude",
        "model": "claude-opus-5-6",
        "mode": "plan",
        "thinking": "model-low",
        "system_prompt": "Be concise",
    }
    body.update(overrides)
    return body


def test_create_list_update_delete_profiles(self_hosted, unified_authenticated_client):
    client = unified_authenticated_client
    _create_endpoint(client)

    created_pi = client.post("/api/settings/profiles", json=_pi_payload())
    assert created_pi.status_code == 200, created_pi.text
    pi_profile = created_pi.json()
    assert len(pi_profile["profile_id"]) == 32
    assert "-" not in pi_profile["profile_id"]
    assert pi_profile == {
        "profile_id": pi_profile["profile_id"],
        "name": "Daily",
        "provider_id": "pi",
        "endpoint_id": "lab",
        "model": "pi-model-a",
        "mode": "",
        "thinking": "",
        "system_prompt": "",
    }

    created_claude = client.post("/api/settings/profiles", json=_claude_payload())
    assert created_claude.status_code == 200, created_claude.text
    claude_profile = created_claude.json()
    assert claude_profile["endpoint_id"] == ""
    assert claude_profile["mode"] == "plan"
    assert claude_profile["thinking"] == "model-low"
    assert claude_profile["system_prompt"] == "Be concise"

    listed = client.get("/api/settings/profiles")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"profiles": [claude_profile, pi_profile]}

    updated = client.put(
        f"/api/settings/profiles/{claude_profile['profile_id']}",
        json=_claude_payload(
            name="Codex Fast",
            provider_id="codex",
            model="gpt-6-luna",
            mode="read-only",
            thinking="high",
            system_prompt="",
        ),
    )
    assert updated.status_code == 200, updated.text
    assert updated.json() == {
        "profile_id": claude_profile["profile_id"],
        "name": "Codex Fast",
        "provider_id": "codex",
        "endpoint_id": "",
        "model": "gpt-6-luna",
        "mode": "read-only",
        "thinking": "high",
        "system_prompt": "",
    }
    assert profile_store.get_profile(_LOCAL_USER, claude_profile["profile_id"]) == Profile(
        profile_id=claude_profile["profile_id"],
        name="Codex Fast",
        provider_id="codex",
        endpoint_id="",
        model="gpt-6-luna",
        mode="read-only",
        thinking="high",
        system_prompt="",
    )

    deleted = client.delete(f"/api/settings/profiles/{pi_profile['profile_id']}")
    assert deleted.status_code == 204
    assert deleted.content == b""
    assert client.delete(f"/api/settings/profiles/{pi_profile['profile_id']}").status_code == 404
    assert [entry["profile_id"] for entry in client.get("/api/settings/profiles").json()["profiles"]] == [
        claude_profile["profile_id"]
    ]


def test_unknown_and_cross_user_profiles_return_404(self_hosted, unified_authenticated_client):
    create_user(_OTHER_USERNAME)
    other_profile = Profile(
        profile_id="other_profile",
        name="Other",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )
    profile_store.insert_profile(_OTHER_USER, other_profile)

    assert unified_authenticated_client.get("/api/settings/profiles").json() == {"profiles": []}
    assert (
        unified_authenticated_client.put(
            "/api/settings/profiles/other_profile", json=_claude_payload()
        ).status_code
        == 404
    )
    assert (
        unified_authenticated_client.delete("/api/settings/profiles/other_profile").status_code
        == 404
    )
    assert profile_store.get_profile(_OTHER_USER, "other_profile") == other_profile
    assert (
        unified_authenticated_client.put(
            "/api/settings/profiles/missing", json=_claude_payload()
        ).status_code
        == 404
    )
    assert unified_authenticated_client.delete("/api/settings/profiles/missing").status_code == 404


@pytest.mark.parametrize(
    ("payload", "fragment"),
    [
        (_pi_payload(name="   "), "Name is required"),
        (_pi_payload(name="x" * 121), "Name must be at most 120"),
        (_pi_payload(provider_id="   "), "Agent Provider is required"),
        (_pi_payload(provider_id="x" * 65), "Agent Provider must be at most 64"),
        (_pi_payload(model="   "), "Model is required"),
        (_pi_payload(model="x" * 257), "Model must be at most 256"),
        (_pi_payload(mode="x" * 129), "Mode must be at most 128"),
        (_pi_payload(thinking="x" * 129), "Thinking option must be at most 128"),
        (_pi_payload(system_prompt="x" * 50001), "System prompt must be at most 50000"),
        (_pi_payload(provider_id="missing"), "Unknown Agent Provider"),
        (_pi_payload(endpoint_id="other"), "not available for Endpoint"),
        (_pi_payload(endpoint_id="x" * 65), "Endpoint must be at most 64"),
        (_pi_payload(model="nope"), "not available for Endpoint"),
        (_claude_payload(endpoint_id="lab"), "Endpoint must be empty"),
        (_claude_payload(model="nope"), "not available for Agent Provider"),
        (_claude_payload(mode="turbo"), "Mode 'turbo' is not available"),
        (_claude_payload(thinking="high"), "Thinking option 'high' is not available"),
    ],
)
def test_invalid_profile_payloads_return_422(
    self_hosted, unified_authenticated_client, payload, fragment
):
    _create_endpoint(unified_authenticated_client)

    response = unified_authenticated_client.post("/api/settings/profiles", json=payload)

    assert response.status_code == 422, response.text
    assert fragment in response.json()["detail"]
    assert unified_authenticated_client.get("/api/settings/profiles").json() == {"profiles": []}


def test_hidden_model_and_disabled_provider_return_422(self_hosted, unified_authenticated_client):
    profile_store.save_provider_settings(
        _LOCAL_USER,
        "claude",
        profile_store.ProviderSettings(hidden_models=("claude-sonnet-5-6",)),
    )
    hidden = unified_authenticated_client.post(
        "/api/settings/profiles", json=_claude_payload(model="claude-sonnet-5-6")
    )
    assert hidden.status_code == 422
    assert "not available for Agent Provider" in hidden.json()["detail"]

    profile_store.save_provider_settings(
        _LOCAL_USER,
        "codex",
        profile_store.ProviderSettings(enabled=False),
    )
    disabled = unified_authenticated_client.post(
        "/api/settings/profiles",
        json=_claude_payload(provider_id="codex", model="gpt-6-luna", mode="read-only", thinking="high"),
    )
    assert disabled.status_code == 422
    assert "disabled" in disabled.json()["detail"]


def test_update_validation_keeps_existing_profile(self_hosted, unified_authenticated_client):
    created = unified_authenticated_client.post(
        "/api/settings/profiles", json=_claude_payload()
    ).json()

    rejected = unified_authenticated_client.put(
        f"/api/settings/profiles/{created['profile_id']}",
        json=_claude_payload(mode="turbo"),
    )

    assert rejected.status_code == 422
    assert profile_store.get_profile(_LOCAL_USER, created["profile_id"]) == Profile(
        profile_id=created["profile_id"],
        name="Claude Plan",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
        mode="plan",
        thinking="model-low",
        system_prompt="Be concise",
    )


def test_external_model_and_provider_option_catalogs(self_hosted, unified_authenticated_client):
    created = unified_authenticated_client.post(
        "/api/settings/profiles",
        json=_claude_payload(model="claude-sonnet-5-6", thinking="high"),
    )
    assert created.status_code == 200, created.text
    assert created.json()["thinking"] == "high"

    profile_store.save_provider_settings(
        _LOCAL_USER,
        "claude",
        profile_store.ProviderSettings(additional_models=("my-model",)),
    )
    added = unified_authenticated_client.post(
        "/api/settings/profiles",
        json=_claude_payload(model="my-model", mode="", thinking="low"),
    )
    assert added.status_code == 200, added.text
    assert added.json()["model"] == "my-model"

    wrong_added_thinking = unified_authenticated_client.post(
        "/api/settings/profiles",
        json=_claude_payload(model="my-model", mode="", thinking="model-low"),
    )
    assert wrong_added_thinking.status_code == 422


def test_daemon_offline_rejects_external_profile_with_reason(
    self_hosted_edition, monkeypatch, unified_authenticated_client
):
    reason = "The Skiplec daemon is not running at http://daemon.test."

    def fail_daemon():
        raise AgentProviderError("provider_unavailable", reason)

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", fail_daemon)

    response = unified_authenticated_client.post(
        "/api/settings/profiles", json=_claude_payload()
    )

    assert response.status_code == 422, response.text
    assert "unavailable" in response.json()["detail"]
    assert reason in response.json()["detail"]


@pytest.mark.usefixtures("configured_platform_provider")
def test_hosted_accepts_only_pi_and_canonicalizes_endpoint(unified_authenticated_client):
    created = unified_authenticated_client.post(
        "/api/settings/profiles",
        json={
            "name": "Built in",
            "provider_id": "pi",
            "endpoint_id": "dmxapi",
            "model": "gpt-4o-mini",
        },
    )
    assert created.status_code == 200, created.text
    assert created.json()["endpoint_id"] == "builtin"

    unknown_model = unified_authenticated_client.post(
        "/api/settings/profiles",
        json={
            "name": "Bad",
            "provider_id": "pi",
            "endpoint_id": "builtin",
            "model": "not-in-list",
        },
    )
    assert unknown_model.status_code == 422

    external = unified_authenticated_client.post(
        "/api/settings/profiles",
        json=_claude_payload(model="claude-opus-5-6"),
    )
    assert external.status_code == 422
    assert "Unknown Agent Provider" in external.json()["detail"]


def test_delete_referenced_profile_clears_purpose_default(self_hosted, unified_authenticated_client):
    created = unified_authenticated_client.post(
        "/api/settings/profiles", json=_claude_payload()
    )
    profile_id = created.json()["profile_id"]
    profile_store.save_purpose_default(_LOCAL_USER, "chat", profile_id)
    assert profile_store.list_purpose_defaults(_LOCAL_USER) == {"chat": profile_id}

    deleted = unified_authenticated_client.delete(f"/api/settings/profiles/{profile_id}")

    assert deleted.status_code == 204
    assert profile_store.list_purpose_defaults(_LOCAL_USER) == {"chat": None}
    assert profile_store.get_profile(_LOCAL_USER, profile_id) is None


def test_ensure_profile_reuses_plain_profile_and_creates_otherwise():
    first = profile_service.ensure_profile(UNIFIED_TEST_USER_CLERK_ID, "ep", "model-x")
    assert first.name == "model-x"
    assert first.provider_id == "pi"
    assert first.endpoint_id == "ep"
    assert first.model == "model-x"
    assert first.mode == ""
    assert first.thinking == ""
    assert first.system_prompt == ""
    assert len(first.profile_id) == 32

    reused = profile_service.ensure_profile(UNIFIED_TEST_USER_CLERK_ID, "ep", "model-x")
    assert reused == first
    assert len(profile_store.list_profiles(UNIFIED_TEST_USER_CLERK_ID)) == 1

    other_endpoint = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "ep2", "model-x"
    )
    assert other_endpoint.profile_id != first.profile_id
    other_model = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "ep", "model-y"
    )
    assert other_model.profile_id != first.profile_id

    profile_store.insert_profile(
        UNIFIED_TEST_USER_CLERK_ID,
        Profile(
            profile_id="custom_prompt",
            name="Custom",
            provider_id="pi",
            endpoint_id="ep3",
            model="model-z",
            system_prompt="Always cite sources",
        ),
    )
    profile_store.insert_profile(
        UNIFIED_TEST_USER_CLERK_ID,
        Profile(
            profile_id="custom_mode",
            name="Custom Mode",
            provider_id="pi",
            endpoint_id="ep4",
            model="model-z",
            mode="plan",
        ),
    )
    profile_store.insert_profile(
        UNIFIED_TEST_USER_CLERK_ID,
        Profile(
            profile_id="other_provider",
            name="Claude",
            provider_id="claude",
            endpoint_id="",
            model="model-z",
        ),
    )
    with_prompt = profile_service.ensure_profile(UNIFIED_TEST_USER_CLERK_ID, "ep3", "model-z")
    with_mode = profile_service.ensure_profile(UNIFIED_TEST_USER_CLERK_ID, "ep4", "model-z")
    assert with_prompt.profile_id not in {"custom_prompt", "other_provider"}
    assert with_mode.profile_id not in {"custom_mode", "other_provider"}
    assert with_prompt.system_prompt == ""
    assert with_mode.mode == ""

    long_model = "m" * 140
    created_long = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "ep5", long_model
    )
    assert created_long.name == "m" * 120
    assert created_long.model == long_model


def test_profiles_require_authentication(monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/settings/profiles").status_code == 401
        assert (
            anonymous.post("/api/settings/profiles", json=_pi_payload()).status_code == 401
        )
        assert (
            anonymous.put("/api/settings/profiles/p1", json=_pi_payload()).status_code == 401
        )
        assert anonymous.delete("/api/settings/profiles/p1").status_code == 401


def test_ensure_profile_keeps_external_source_and_thinking_in_the_name(self_hosted):
    first = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "agent:claude", "claude-opus-5-6", "high"
    )
    assert (
        first.name,
        first.provider_id,
        first.endpoint_id,
        first.model,
        first.thinking,
    ) == ("Claude Code · claude-opus-5-6 · high", "claude", "", "claude-opus-5-6", "high")

    reused = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "agent:claude", "claude-opus-5-6", "high"
    )
    assert reused == first
    other_thinking = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "agent:claude", "claude-opus-5-6", "low"
    )
    assert other_thinking.profile_id != first.profile_id
    assert other_thinking.name == "Claude Code · claude-opus-5-6 · low"
    assert len(profile_store.list_profiles(UNIFIED_TEST_USER_CLERK_ID)) == 2


def test_ensure_profile_names_and_validates_pi_thinking():
    created = profile_service.ensure_profile(
        UNIFIED_TEST_USER_CLERK_ID, "ep", "claude-opus-5-6", "high"
    )
    assert (created.name, created.thinking) == ("claude-opus-5-6 · high", "high")
    with pytest.raises(profile_service.ProfileValidationError):
        profile_service.ensure_profile(UNIFIED_TEST_USER_CLERK_ID, "ep", "pi-model-a", "low")


def test_pi_profile_thinking_uses_the_model_efforts(self_hosted, unified_authenticated_client):
    client = unified_authenticated_client
    _create_endpoint(client, model_ids=("claude-opus-5-6", "pi-model-a"))

    accepted = client.post(
        "/api/settings/profiles",
        json=_pi_payload(model="claude-opus-5-6", thinking="high"),
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["thinking"] == "high"

    unsupported = client.post(
        "/api/settings/profiles",
        json=_pi_payload(model="claude-opus-5-6", thinking="minimal"),
    )
    assert unsupported.status_code == 422
    assert "Thinking option 'minimal' is not available" in unsupported.json()["detail"]

    unknown_model = client.post(
        "/api/settings/profiles",
        json=_pi_payload(model="pi-model-a", thinking="low"),
    )
    assert unknown_model.status_code == 422
    assert "Thinking option 'low' is not available" in unknown_model.json()["detail"]


def _store_profile(profile_id: str, **overrides) -> None:
    values = {
        "profile_id": profile_id,
        "name": profile_id,
        "provider_id": "pi",
        "endpoint_id": "lab",
        "model": "pi-model-a",
    }
    values.update(overrides)
    profile_store.insert_profile(_LOCAL_USER, Profile(**values))


def test_session_profile_uses_the_purpose_default_for_the_same_source_and_model():
    _store_profile("default", system_prompt="Default prompt")
    _store_profile("other", system_prompt="Other prompt")
    profile_store.save_purpose_default(_LOCAL_USER, "chat", "default")

    assert (
        profile_service.session_profile(_LOCAL_USER, "chat", "lab", "pi-model-a").profile_id
        == "default"
    )


def test_session_profile_ignores_a_default_with_another_source_or_model():
    _store_profile("default", system_prompt="Default prompt")
    _store_profile("matching", endpoint_id="other", system_prompt="Matching prompt")
    profile_store.save_purpose_default(_LOCAL_USER, "chat", "default")

    assert (
        profile_service.session_profile(_LOCAL_USER, "chat", "other", "pi-model-a").profile_id
        == "matching"
    )
    assert profile_service.session_profile(_LOCAL_USER, "chat", "other", "pi-model-b") is None


def test_session_profile_uses_the_only_profile_with_a_mode_or_prompt():
    _store_profile("bare")
    assert profile_service.session_profile(_LOCAL_USER, "chat", "lab", "pi-model-a") is None

    _store_profile("prompted", system_prompt="Be concise")
    assert (
        profile_service.session_profile(_LOCAL_USER, "chat", "lab", "pi-model-a").profile_id
        == "prompted"
    )

    _store_profile("moded", provider_id="claude", endpoint_id="", model="claude-opus-5-6", mode="plan")
    assert (
        profile_service.session_profile(
            _LOCAL_USER, "chat", "agent:claude", "claude-opus-5-6"
        ).profile_id
        == "moded"
    )

    _store_profile("second", mode="plan")
    assert profile_service.session_profile(_LOCAL_USER, "chat", "lab", "pi-model-a") is None


def test_session_profile_compares_provider_and_source_not_only_the_model():
    _store_profile("claude", provider_id="claude", endpoint_id="", model="claude-opus-5-6", system_prompt="Claude")
    _store_profile("codex", provider_id="codex", endpoint_id="", model="claude-opus-5-6", system_prompt="Codex")

    assert (
        profile_service.session_profile(
            _LOCAL_USER, "chat", "agent:claude", "claude-opus-5-6"
        ).profile_id
        == "claude"
    )
    assert (
        profile_service.session_profile(
            _LOCAL_USER, "chat", "agent:codex", "claude-opus-5-6"
        ).profile_id
        == "codex"
    )
    assert (
        profile_service.session_profile(
            _LOCAL_USER, "chat", "agent:antigravity", "claude-opus-5-6"
        )
        is None
    )
