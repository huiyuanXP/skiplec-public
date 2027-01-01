"""Per-purpose default Profiles: registry, validation, fallback and legacy migration."""

from __future__ import annotations

from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock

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
from app.llm import agent_provider_registry, endpoint_config_service, profile_store, url_security
from app.llm.endpoint_config_service import DispatchSelectionError
from app.llm.model_defaults_service import (
    require_model_default,
    resolve_model_default,
    resolve_model_defaults,
    save_profile_default,
)
from app.llm.profile_store import Profile
from app.llm.purpose_registry import PurposeDefinition, register_purpose, unregister_purpose
from tests.conftest import create_user

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

USER = settings.LOCAL_USER_CLERK_ID
EXPECTED_PURPOSES = {"chat", "note_generation", "translation", "vibe_study", "cheatsheet", "knowledge_suggestion"}


def _clear_user_rows() -> None:
    with Session(engine) as session:
        for model in (
            PurposeDefaultRow,
            AgentProfileRow,
            AgentProviderSettingsRow,
            LLMProviderConfig,
        ):
            for row in session.exec(select(model).where(model.clerk_user_id == USER)):
                session.delete(row)
        session.commit()


@pytest.fixture(autouse=True)
def clean_defaults(unified_authenticated_client):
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
    endpoint_id="mine",
    *,
    base_url="https://api.example.com/v1",
    models=("m1", "m2"),
    enabled=True,
):
    created = client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": endpoint_id,
            "display_name": endpoint_id.title(),
            "driver": "openai_chat",
            "base_url": base_url,
            "models_url": "",
            "api_key": "sk-secret-abcd1234",
            "default_model": models[0],
            "model_ids": list(models),
            "is_active": False,
        },
    )
    assert created.status_code == 200, created.text
    if not enabled:
        disabled = client.post(f"/api/config/endpoints/{endpoint_id}/enabled", json={"enabled": False})
        assert disabled.status_code == 200, disabled.text
    return created.json()


def _insert_profile(
    profile_id,
    *,
    endpoint_id="mine",
    model="m2",
    name=None,
    provider_id="pi",
    mode="",
    thinking="",
    system_prompt="",
):
    profile_store.insert_profile(
        USER,
        Profile(
            profile_id=profile_id,
            name=name or profile_id,
            provider_id=provider_id,
            endpoint_id=endpoint_id,
            model=model,
            mode=mode,
            thinking=thinking,
            system_prompt=system_prompt,
        ),
    )


def _defaults(client):
    response = client.get("/api/settings/model-defaults")
    assert response.status_code == 200, response.text
    return response.json()["defaults"]


def _save(client, purpose, body):
    response = client.put(f"/api/settings/model-defaults/{purpose}", json=body)
    assert response.status_code == 200, response.text
    return response.json()["defaults"][purpose]


def test_response_has_every_purpose_and_falls_back_when_nothing_is_saved(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", lambda _u: None)

    defaults = _defaults(unified_authenticated_client)

    assert set(defaults) == EXPECTED_PURPOSES
    for entry in defaults.values():
        assert set(entry) == {
            "profile_id",
            "profile_name",
            "endpoint_id",
            "model",
            "source",
            "invalidated",
            "thinking",
        }
        assert entry["profile_id"] is None and entry["profile_name"] is None
        assert entry["source"] == "fallback"
        assert entry["invalidated"] is None
        assert entry["endpoint_id"] == ""
        assert entry["model"] == ""
        assert entry["thinking"] == ""


def test_resolution_reads_profiles_and_catalog_once_per_request(
    unified_authenticated_client, monkeypatch
):
    from app.llm import model_defaults_service as service

    calls = {"profiles": 0, "catalog": 0}
    original_profiles = profile_store.list_profiles
    original_catalog = service.load_model_catalog

    def count_profiles(clerk_user_id):
        calls["profiles"] += 1
        return original_profiles(clerk_user_id)

    def count_catalog(clerk_user_id, *, role="user"):
        calls["catalog"] += 1
        return original_catalog(clerk_user_id, role=role)

    monkeypatch.setattr(profile_store, "list_profiles", count_profiles)
    monkeypatch.setattr(service, "load_model_catalog", count_catalog)
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", lambda _u: None)

    _defaults(unified_authenticated_client)

    assert calls == {"profiles": 1, "catalog": 1}


def test_save_read_and_echo_one_purpose(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client)

    entry = _save(unified_authenticated_client, "chat", {"endpoint_id": "mine", "model": "m2"})

    assert entry["endpoint_id"] == "mine"
    assert entry["model"] == "m2"
    assert entry["source"] == "saved"
    assert entry["profile_id"]
    assert entry["profile_name"] == "m2"
    assert entry["invalidated"] is None
    assert _defaults(unified_authenticated_client)["chat"] == entry
    assert _defaults(unified_authenticated_client)["note_generation"]["source"] == "fallback"


def test_plugin_purpose_can_be_registered_then_saved_and_resolved(unified_authenticated_client):
    register_purpose(PurposeDefinition("test_plugin_purpose"))
    try:
        _create_endpoint(unified_authenticated_client)
        entry = _save(
            unified_authenticated_client,
            "test_plugin_purpose",
            {"endpoint_id": "mine", "model": "m2"},
        )

        assert entry["source"] == "saved"
        assert (entry["endpoint_id"], entry["model"]) == ("mine", "m2")
        assert _defaults(unified_authenticated_client)["test_plugin_purpose"] == entry
    finally:
        unregister_purpose("test_plugin_purpose")

    response = unified_authenticated_client.put(
        "/api/settings/model-defaults/test_plugin_purpose",
        json={"endpoint_id": "mine", "model": "m2"},
    )
    assert response.status_code == 404


def test_restoring_an_endpoint_reactivates_the_saved_profile_and_purpose_default(
    unified_authenticated_client,
):
    _create_endpoint(unified_authenticated_client)
    saved = _save(
        unified_authenticated_client, "chat", {"endpoint_id": "mine", "model": "m2"}
    )
    assert unified_authenticated_client.delete("/api/config/endpoints/mine").status_code == 200

    invalidated = _defaults(unified_authenticated_client)["chat"]
    assert invalidated["source"] == "fallback"
    assert invalidated["invalidated"]["reason"] == "endpoint_missing"

    restored = unified_authenticated_client.post("/api/html_notes/trash/endpoint/mine/restore")
    assert restored.status_code == 200, restored.text

    entry = _defaults(unified_authenticated_client)["chat"]
    assert entry["source"] == "saved"
    assert (entry["endpoint_id"], entry["model"]) == ("mine", "m2")
    assert entry["profile_id"] == saved["profile_id"]
    assert entry["invalidated"] is None


def test_removing_a_model_invalidates_the_saved_profile_and_falls_back(
    unified_authenticated_client,
):
    _create_endpoint(unified_authenticated_client)
    saved = _save(
        unified_authenticated_client, "vibe_study", {"endpoint_id": "mine", "model": "m2"}
    )
    updated = unified_authenticated_client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": "mine",
            "display_name": "Mine",
            "driver": "openai_chat",
            "base_url": "https://api.example.com/v1",
            "models_url": "",
            "api_key": "sk-secret-abcd1234",
            "default_model": "m1",
            "model_ids": ["m1"],
            "is_active": False,
        },
    )
    assert updated.status_code == 200, updated.text

    entry = _defaults(unified_authenticated_client)["vibe_study"]
    assert entry["source"] == "fallback"
    assert (entry["endpoint_id"], entry["model"]) == ("mine", "m1")
    assert entry["invalidated"] == {
        "profile_id": saved["profile_id"],
        "profile_name": "m2",
        "endpoint_id": "mine",
        "model": "m2",
        "reason": "model_unavailable",
    }
    with pytest.raises(DispatchSelectionError) as refused:
        resolve_model_default(USER, "testuser", "vibe_study")
    assert (refused.value.code, refused.value.model) == ("model_unavailable", "m2")


def test_knowledge_suggestion_follows_note_generation_default(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client)
    _save(unified_authenticated_client, "note_generation", {"endpoint_id": "mine", "model": "m2"})

    followed = _defaults(unified_authenticated_client)["knowledge_suggestion"]

    assert followed["source"] == "fallback"
    assert (followed["endpoint_id"], followed["model"]) == ("mine", "m2")
    assert followed["invalidated"] is None

    chosen = _save(
        unified_authenticated_client, "knowledge_suggestion", {"endpoint_id": "mine", "model": "m1"}
    )
    assert chosen["source"] == "saved"
    assert (chosen["endpoint_id"], chosen["model"]) == ("mine", "m1")
    assert _defaults(unified_authenticated_client)["note_generation"]["model"] == "m2"


def test_saving_a_profile_reference_uses_that_profile(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client)
    _insert_profile("p_named", name="Study voice", endpoint_id="mine", model="m2")

    entry = _save(unified_authenticated_client, "chat", {"profile_id": "p_named"})

    assert entry == {
        "profile_id": "p_named",
        "profile_name": "Study voice",
        "endpoint_id": "mine",
        "model": "m2",
        "source": "saved",
        "invalidated": None,
        "thinking": "",
    }


def test_shortcut_save_reuses_existing_plain_profile(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client)
    _insert_profile("p_plain", name="Plain", endpoint_id="mine", model="m2")

    entry = _save(unified_authenticated_client, "chat", {"endpoint_id": "mine", "model": "m2"})

    assert entry["profile_id"] == "p_plain"
    assert entry["profile_name"] == "Plain"
    assert [profile.profile_id for profile in profile_store.list_profiles(USER)] == ["p_plain"]


def test_shortcut_save_never_reuses_or_rewrites_a_profile_with_system_prompt(
    unified_authenticated_client,
):
    _create_endpoint(unified_authenticated_client)
    _insert_profile(
        "p_prompted",
        name="Prompted",
        endpoint_id="mine",
        model="m1",
        system_prompt="Answer tersely.",
    )

    entry = _save(unified_authenticated_client, "chat", {"endpoint_id": "mine", "model": "m1"})

    assert entry["profile_id"] != "p_prompted"
    assert entry["profile_name"] == "m1"
    profiles = {profile.profile_id: profile for profile in profile_store.list_profiles(USER)}
    assert set(profiles) == {"p_prompted", entry["profile_id"]}
    assert profiles["p_prompted"].system_prompt == "Answer tersely."
    assert profiles[entry["profile_id"]].system_prompt == ""
    assert profiles[entry["profile_id"]].mode == ""
    assert profiles[entry["profile_id"]].thinking == ""


def _claude_catalog(*, available=True, model="claude-opus-5-6", hidden=False, sessions: bool | None = True):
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
                    "thinking_options": [],
                }
            ],
            "modes": [],
            "thinking_options": [],
            "status": {
                "available": available,
                "code": "" if available else "not_signed_in",
                "reason": "" if available else "Sign in to Claude Code in Settings → Agent Providers.",
            },
            "capabilities": capabilities,
        }
    ]


def test_external_provider_without_sessions_is_rejected_for_chat_defaults_with_reason(
    unified_authenticated_client, monkeypatch
):
    catalog = _claude_catalog()
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: catalog)
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )
    assert _save(unified_authenticated_client, "chat", {"profile_id": "p_claude"})["source"] == "saved"

    catalog = _claude_catalog(sessions=None)
    response = unified_authenticated_client.put(
        "/api/settings/model-defaults/chat", json={"profile_id": "p_claude"}
    )

    assert response.status_code == 422
    assert "newer Skiplec daemon" in response.json()["detail"]
    assert "restart the daemon" in response.json()["detail"]
    defaults = _defaults(unified_authenticated_client)
    assert defaults["chat"]["source"] == "fallback"
    assert defaults["chat"]["invalidated"]["reason"] == "provider_unsupported"
    saved = _save(unified_authenticated_client, "note_generation", {"profile_id": "p_claude"})
    assert saved["source"] == "saved"
    assert saved["endpoint_id"] == "agent:claude"


def test_external_provider_with_sessions_is_saved_for_chat_and_vibe_study_defaults(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    _create_endpoint(unified_authenticated_client)
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )

    for purpose in ("chat", "vibe_study"):
        entry = _save(unified_authenticated_client, purpose, {"profile_id": "p_claude"})
        assert entry["source"] == "saved"
        assert (entry["endpoint_id"], entry["model"]) == ("agent:claude", "claude-opus-5-6")
        assert entry["invalidated"] is None


def test_external_provider_profile_is_saved_and_resolved_for_a_chat_capability_purpose(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    _create_endpoint(unified_authenticated_client)
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )

    entry = _save(unified_authenticated_client, "note_generation", {"profile_id": "p_claude"})

    assert entry == {
        "profile_id": "p_claude",
        "profile_name": "Claude",
        "endpoint_id": "agent:claude",
        "model": "claude-opus-5-6",
        "source": "saved",
        "invalidated": None,
        "thinking": "",
    }
    resolved = resolve_model_default(USER, "testuser", "note_generation")
    assert (resolved.endpoint_id, resolved.model, resolved.source) == (
        "agent:claude",
        "claude-opus-5-6",
        "saved",
    )


def test_external_profile_offline_keeps_the_selection_and_reports_the_reason(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    _create_endpoint(unified_authenticated_client)
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )
    saved = _save(unified_authenticated_client, "note_generation", {"profile_id": "p_claude"})
    assert saved["source"] == "saved"

    from app.gateway.errors import AgentProviderError

    def offline():
        raise AgentProviderError(
            "provider_unavailable",
            "The Skiplec daemon is not running. Start it with 'npm run -s skiplec -- daemon start'.",
        )

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", offline)

    entry = _defaults(unified_authenticated_client)["note_generation"]
    assert entry["source"] == "fallback"
    assert entry["invalidated"] == {
        "profile_id": "p_claude",
        "profile_name": "Claude",
        "endpoint_id": "agent:claude",
        "model": "claude-opus-5-6",
        "reason": "provider_unavailable",
    }
    with pytest.raises(AgentProviderError, match="daemon is not running"):
        resolve_model_default(USER, "testuser", "note_generation")
    assert profile_store.list_purpose_defaults(USER)["note_generation"] == "p_claude"


def test_external_profile_unavailable_reports_the_specific_reason_on_save(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )
    monkeypatch.setattr(
        agent_provider_registry,
        "_load_daemon_catalog",
        lambda: _claude_catalog(available=False),
    )

    response = unified_authenticated_client.put(
        "/api/settings/model-defaults/note_generation", json={"profile_id": "p_claude"}
    )

    assert response.status_code == 422
    assert "Sign in to Claude Code" in response.json()["detail"]


def test_regular_user_can_save_an_external_profile_with_a_visible_model(
    unified_authenticated_client, local_regular_user, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )

    entry = _save(unified_authenticated_client, "note_generation", {"profile_id": "p_claude"})

    assert entry["source"] == "saved"
    assert entry["endpoint_id"] == "agent:claude"


def test_catalog_is_loaded_once_per_request(
    unified_authenticated_client, monkeypatch
):
    calls = {"daemon": 0}
    catalog = _claude_catalog()

    def load_catalog():
        calls["daemon"] += 1
        return catalog

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", load_catalog)
    monkeypatch.setattr(
        "app.paper_reader.settings_service.read_legacy_translation_model", lambda _u: None
    )

    _defaults(unified_authenticated_client)
    assert calls["daemon"] == 1

    _insert_profile(
        "p_claude",
        name="Claude",
        provider_id="claude",
        endpoint_id="",
        model="claude-opus-5-6",
    )
    calls["daemon"] = 0
    _save(unified_authenticated_client, "translation", {"profile_id": "p_claude"})
    assert calls["daemon"] == 1

    calls["daemon"] = 0
    _defaults(unified_authenticated_client)
    assert calls["daemon"] == 1


def test_other_users_defaults_are_invisible_and_isolated(
    unified_authenticated_client, monkeypatch, configured_platform_provider
):
    """Hosted users keep separate saved defaults; one user's entry stays invisible to the other."""
    from fastapi.testclient import TestClient

    from app.auth.service import create_access_token
    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    other_name = "defaults_other_user"
    other_clerk = create_user(other_name)
    other = TestClient(app)
    other.cookies.set(
        settings.AUTH_COOKIE_NAME, create_access_token(clerk_user_id=other_clerk, username=other_name)
    )
    try:
        platform_model = "gpt-4o-mini"
        assert (
            other.put(
                "/api/settings/model-defaults/chat",
                json={"endpoint_id": "builtin", "model": platform_model},
            ).status_code
            == 200
        )

        assert _defaults(unified_authenticated_client)["chat"]["source"] == "fallback"
        assert _defaults(other)["chat"]["model"] == platform_model
    finally:
        with Session(engine) as session:
            for model in (PurposeDefaultRow, AgentProfileRow):
                for row in session.exec(select(model).where(model.clerk_user_id == other_clerk)):
                    session.delete(row)
            session.commit()
        user_delete = text("DELETE FROM auth_users WHERE clerk_user_id = :id")
        with engine.begin() as connection:
            connection.execute(
                text("DELETE FROM llm_provider_configs WHERE clerk_user_id = :id"), {"id": other_clerk}
            )
            connection.execute(user_delete, {"id": other_clerk})


@pytest.fixture
def local_regular_user(monkeypatch):
    """The local account acts as a regular user for the purpose-allowlist scenarios."""
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")


def test_require_model_default_raises_model_not_configured_without_a_usable_model():
    with pytest.raises(DispatchSelectionError) as refused:
        require_model_default(USER, "testuser", "note_generation")

    assert refused.value.code == "model_not_configured"
    assert refused.value.endpoint_id == ""
    assert refused.value.model is None
    assert str(refused.value) == (
        "No model is set up yet. Add an API key and choose models in Settings → Models."
    )


def test_require_model_default_returns_the_first_catalog_model(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client, models=("m1", "m2"))

    resolved = require_model_default(USER, "testuser", "note_generation")

    assert (resolved.endpoint_id, resolved.model, resolved.source) == ("mine", "m1", "fallback")


def test_hosted_require_model_default_reports_the_unconfigured_platform(monkeypatch):
    from app.llm.endpoint_config_service import (
        ENDPOINT_NOT_CONFIGURED_DETAIL,
        BuiltinEndpointNotConfiguredError,
    )

    monkeypatch.setattr(settings, "APP_MODE", "clerk")

    with pytest.raises(BuiltinEndpointNotConfiguredError) as refused:
        require_model_default(USER, "testuser", "note_generation")

    assert str(refused.value) == ENDPOINT_NOT_CONFIGURED_DETAIL


def test_self_hosted_fallback_uses_the_first_catalog_model_for_regular_users(
    unified_authenticated_client, local_regular_user
):
    _create_endpoint(unified_authenticated_client, models=("m1", "m2"))

    defaults = _defaults(unified_authenticated_client)

    assert defaults["note_generation"]["model"] == "m1"
    assert defaults["cheatsheet"]["model"] == "m1"


@pytest.mark.parametrize(
    ("purpose", "body", "status"),
    [
        ("unknown", {"endpoint_id": "dmxapi", "model": "anything"}, 404),
        ("chat", {"endpoint_id": "unknown-endpoint", "model": "m1"}, 422),
        ("chat", {"endpoint_id": "dmxapi", "model": "not-in-list"}, 422),
        ("chat", {"endpoint_id": "dmxapi"}, 422),
        ("chat", {"model": "m1"}, 422),
        ("chat", {"endpoint_id": "   ", "model": "m1"}, 422),
        ("chat", {"provider_id": "dmxapi", "model": "m1"}, 422),
        ("chat", {"profile_id": "missing-profile"}, 422),
        ("chat", {"profile_id": None, "endpoint_id": "dmxapi", "model": "m1"}, 422),
        ("chat", {}, 422),
    ],
)
def test_invalid_purpose_or_model_is_422(unified_authenticated_client, purpose, body, status):
    response = unified_authenticated_client.put(f"/api/settings/model-defaults/{purpose}", json=body)

    assert response.status_code == status, response.text


def test_disabled_endpoint_cannot_be_saved(unified_authenticated_client):
    _create_endpoint(unified_authenticated_client, enabled=False)

    response = unified_authenticated_client.put(
        "/api/settings/model-defaults/chat",
        json={"endpoint_id": "mine", "model": "m1"},
    )

    assert response.status_code == 422
    assert "disabled" in response.json()["detail"].lower()


@pytest.mark.parametrize(
    ("purpose", "body", "status"),
    [
        ("unknown", {"endpoint_id": "dmxapi", "model": "anything"}, 404),
        ("chat", {"endpoint_id": "dmxapi", "model": "not-in-list"}, 422),
        ("chat", {"profile_id": "missing-profile"}, 422),
    ],
)
def test_invalid_purpose_or_model_is_rejected(unified_authenticated_client, purpose, body, status):
    response = unified_authenticated_client.put(f"/api/settings/model-defaults/{purpose}", json=body)

    assert response.status_code == status, response.text


def test_requires_authentication(monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/settings/model-defaults").status_code == 401
        assert (
            anonymous.put(
                "/api/settings/model-defaults/chat",
                json={"endpoint_id": "dmxapi", "model": "x"},
            ).status_code
            == 401
        )


def test_data_api_runtime_reads_writes_and_falls_back_through_the_repository(monkeypatch):
    from app.persistence import agent_profiles as repository

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    endpoint = endpoint_config_service.EndpointRuntimeConfig(
        endpoint_id="dmxapi",
        display_name="DMXAPI",
        driver="openai_chat",
        base_url="https://dmx.example/v1",
        models_url="",
        api_key="key",
        default_model="chat-primary",
        model_ids=["chat-primary", "chat-secondary"],
        is_active=True,
        is_system=True,
    )
    profiles = {
        "p1": repository.AgentProfileRecord(
            "user-1",
            "p1",
            "Mine",
            "pi",
            "dmxapi",
            "chat-secondary",
            "",
            "",
            "",
            datetime(2026, 1, 1),
        )
    }
    defaults: dict[str, str | None] = {}
    calls = []

    def list_profiles(clerk_user_id):
        calls.append(("profiles", clerk_user_id))
        return list(profiles.values())

    def list_purpose_defaults(clerk_user_id):
        return [
            repository.PurposeDefaultRecord(clerk_user_id, purpose, profile_id, datetime(2026, 1, 1))
            for purpose, profile_id in defaults.items()
        ]

    def save_purpose_default(clerk_user_id, purpose, profile_id):
        calls.append(("save", purpose, profile_id))
        defaults[purpose] = profile_id

    def seed_purpose_default(clerk_user_id, purpose, profile_id):
        calls.append(("seed", purpose, profile_id))
        defaults.setdefault(purpose, profile_id)

    monkeypatch.setattr(repository, "list_profiles", list_profiles)
    monkeypatch.setattr(repository, "list_purpose_defaults", list_purpose_defaults)
    monkeypatch.setattr(repository, "save_purpose_default", save_purpose_default)
    monkeypatch.setattr(repository, "seed_purpose_default", seed_purpose_default)
    monkeypatch.setattr(
        "app.llm.model_catalog.allowed_endpoints", lambda _uid: [endpoint]
    )
    monkeypatch.setattr("app.llm.model_catalog.list_agent_providers", lambda _uid: [])
    monkeypatch.setattr(
        "app.paper_reader.settings_service.read_legacy_translation_model", lambda _username: None
    )

    saved = save_profile_default("user-1", "user", "chat", "p1")

    assert saved["chat"].endpoint_id == "dmxapi"
    assert saved["chat"].model == "chat-secondary"
    assert saved["chat"].source == "saved"
    assert saved["chat"].profile.profile_id == "p1"
    assert saved["chat"].profile.name == "Mine"
    assert ("save", "chat", "p1") in calls
    assert ("seed", "translation", None) in calls
    assert saved["translation"].source == "fallback"


def test_data_api_runtime_resolves_null_default_to_fallback(monkeypatch):
    from app.persistence import agent_profiles as repository

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    endpoint = endpoint_config_service.EndpointRuntimeConfig(
        endpoint_id="dmxapi",
        display_name="DMXAPI",
        driver="openai_chat",
        base_url="https://dmx.example/v1",
        models_url="",
        api_key="key",
        default_model="chat-primary",
        model_ids=["chat-primary"],
        is_active=True,
        is_system=True,
    )
    monkeypatch.setattr(
        repository,
        "list_profiles",
        lambda _uid: [],
    )
    monkeypatch.setattr(
        repository,
        "list_purpose_defaults",
        lambda uid: [repository.PurposeDefaultRecord(uid, "chat", None, datetime(2026, 1, 1))],
    )
    monkeypatch.setattr(
        repository,
        "seed_purpose_default",
        lambda *_args: None,
    )
    monkeypatch.setattr(
        "app.llm.model_catalog.allowed_endpoints", lambda _uid: [endpoint]
    )
    monkeypatch.setattr("app.llm.model_catalog.list_agent_providers", lambda _uid: [])
    monkeypatch.setattr(
        "app.paper_reader.settings_service.read_legacy_translation_model", lambda _username: None
    )

    resolved = resolve_model_default("user-1", "user", "chat")

    assert resolved.endpoint_id == "dmxapi"
    assert resolved.model == "chat-primary"
    assert resolved.source == "fallback"
    assert resolved.profile is None
    assert resolved.invalidated is None


def test_legacy_translation_default_migrates_once_and_stays_auto_after_reset(
    unified_authenticated_client, monkeypatch
):
    _create_endpoint(unified_authenticated_client)
    read = Mock(return_value=("mine", "m1"))
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", read)

    first = _defaults(unified_authenticated_client)["translation"]
    assert first["source"] == "saved"
    assert (first["endpoint_id"], first["model"]) == ("mine", "m1")
    assert first["profile_id"]
    assert read.call_count == 1

    cleared = _save(unified_authenticated_client, "translation", {"profile_id": None})
    assert cleared["source"] == "fallback"

    _defaults(unified_authenticated_client)
    _defaults(unified_authenticated_client)
    assert read.call_count == 1


@pytest.mark.parametrize("purpose", ["note_generation", "cheatsheet", "knowledge_suggestion"])
def test_self_hosted_regular_user_saves_any_endpoint_model(
    unified_authenticated_client, purpose, local_regular_user
):
    _create_endpoint(unified_authenticated_client)
    _insert_profile("p_chat_only", endpoint_id="mine", model="m1")

    direct = unified_authenticated_client.put(
        f"/api/settings/model-defaults/{purpose}",
        json={"endpoint_id": "mine", "model": "m1"},
    )
    by_profile = unified_authenticated_client.put(
        f"/api/settings/model-defaults/{purpose}", json={"profile_id": "p_chat_only"}
    )

    assert direct.status_code == 200, direct.text
    assert by_profile.status_code == 200, by_profile.text
    entry = _defaults(unified_authenticated_client)[purpose]
    assert (entry["source"], entry["endpoint_id"], entry["model"]) == ("saved", "mine", "m1")


@pytest.mark.parametrize("purpose", ["note_generation", "cheatsheet", "knowledge_suggestion"])
def test_self_hosted_regular_user_saved_profile_stays_valid(
    unified_authenticated_client, purpose, local_regular_user
):
    _create_endpoint(unified_authenticated_client)
    _insert_profile("p_chat_only", name="Chat only", endpoint_id="mine", model="m1")
    profile_store.save_purpose_default(USER, purpose, "p_chat_only")

    entry = _defaults(unified_authenticated_client)[purpose]

    assert entry["source"] == "saved"
    assert entry["invalidated"] is None
    assert (entry["endpoint_id"], entry["model"]) == ("mine", "m1")


def test_system_endpoint_restricted_for_calls_and_defaults(
    unified_authenticated_client, monkeypatch, configured_platform_provider
):
    """A hosted regular user resolves only the platform endpoint and saves only its models."""
    service = endpoint_config_service
    monkeypatch.setattr(service.settings, "APP_MODE", "clerk")
    client = unified_authenticated_client
    with pytest.raises(service.EndpointNotFoundError):
        service.get_endpoint_config(USER, "newapi")
    assert (
        client.put(
            "/api/settings/model-defaults/chat",
            json={"endpoint_id": "newapi", "model": "gpt-6-luna"},
        ).status_code
        == 422
    )
    assert "newapi" not in {p["endpoint_id"] for p in client.get("/api/config/endpoints").json()["endpoints"]}


def test_absent_legacy_file_is_read_only_once(monkeypatch):
    read = Mock(return_value=None)
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", read)
    for _ in range(2):
        result = resolve_model_defaults(USER, "testuser")["translation"]
        assert result.source == "fallback" and result.invalidated is None
    read.assert_called_once_with("testuser")


def test_direct_save_keeps_external_thinking_and_reuses_one_profile(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    body = {"endpoint_id": "agent:claude", "model": "claude-opus-5-6", "thinking": "high"}

    first = _save(unified_authenticated_client, "note_generation", body)

    assert (first["endpoint_id"], first["model"], first["thinking"], first["source"]) == (
        "agent:claude",
        "claude-opus-5-6",
        "high",
        "saved",
    )
    assert first["profile_name"] == "Claude Code · claude-opus-5-6 · high"
    second = _save(unified_authenticated_client, "note_generation", body)
    assert second == first
    assert _defaults(unified_authenticated_client)["note_generation"] == first
    assert [profile.profile_id for profile in profile_store.list_profiles(USER)] == [
        first["profile_id"]
    ]


def test_direct_save_rejects_an_external_source_for_a_tool_purpose_with_its_reason(
    unified_authenticated_client, monkeypatch
):
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: _claude_catalog())
    register_purpose(PurposeDefinition("test_tools_purpose", needs="tools"))
    try:
        response = unified_authenticated_client.put(
            "/api/settings/model-defaults/test_tools_purpose",
            json={"endpoint_id": "agent:claude", "model": "claude-opus-5-6"},
        )
    finally:
        unregister_purpose("test_tools_purpose")

    assert response.status_code == 422
    assert "built-in agent" in response.json()["detail"]
    assert "API model" in response.json()["detail"]
    assert profile_store.list_profiles(USER) == []


def test_saving_the_same_model_on_each_endpoint_resolves_to_that_endpoint(
    unified_authenticated_client,
):
    _create_endpoint(unified_authenticated_client, "first", models=("shared",))
    _create_endpoint(unified_authenticated_client, "second", models=("shared",))

    second = _save(
        unified_authenticated_client, "chat", {"endpoint_id": "second", "model": "shared"}
    )
    assert (second["endpoint_id"], second["model"], second["source"]) == (
        "second",
        "shared",
        "saved",
    )
    assert resolve_model_default(USER, "testuser", "chat").endpoint_id == "second"

    first = _save(
        unified_authenticated_client, "chat", {"endpoint_id": "first", "model": "shared"}
    )
    assert (first["endpoint_id"], first["model"], first["source"]) == (
        "first",
        "shared",
        "saved",
    )
    resolved = resolve_model_default(USER, "testuser", "chat")
    assert (resolved.endpoint_id, resolved.model, resolved.source) == (
        "first",
        "shared",
        "saved",
    )
