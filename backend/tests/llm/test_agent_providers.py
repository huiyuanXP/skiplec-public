"""Agent Provider registry and routes: editions, daemon catalog, settings and validation."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AgentProviderSettingsRow, LLMProviderConfig
from app.gateway.capabilities import Capability
from app.llm import agent_provider_registry, profile_store, url_security
from app.llm.agent_provider_registry import (
    agent_unsupported_reason,
    get_agent_provider,
    require_agent_model,
    update_provider_settings,
)
from app.llm.daemon_client import AgentProviderError
from app.llm.model_efforts import supported_efforts
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

_USER_IDS = (UNIFIED_TEST_USER_CLERK_ID, settings.LOCAL_USER_CLERK_ID)
_THINKING = [
    {"id": "low", "label": "Low"},
    {"id": "high", "label": "High"},
]
_MODEL_THINKING = [{"id": "model-low", "label": "Model Low"}]


@pytest.fixture(autouse=True)
def clean_agent_provider_rows():
    _clear_user_rows()
    yield
    _clear_user_rows()


def _clear_user_rows() -> None:
    with Session(engine) as session:
        for model in (AgentProviderSettingsRow, LLMProviderConfig):
            for row in session.exec(select(model).where(model.clerk_user_id.in_(_USER_IDS))):
                session.delete(row)
        session.commit()


def _status(available: bool = True, code: str = "", reason: str = "") -> dict:
    return {"available": available, "code": code, "reason": reason}


def _caps(
    images: bool = True,
    structured_output: str = "native",
    streaming: bool = True,
    sessions: bool | None = True,
) -> dict:
    caps = {"images": images, "structured_output": structured_output, "streaming": streaming}
    if sessions is not None:
        caps["sessions"] = sessions
    return caps


def _catalog() -> list[dict]:
    return [
        {
            "id": "claude",
            "label": "Claude Code",
            "extends": "claude",
            "description": "Ignored built-in description",
            "models": [
                {"id": "claude-opus-5-6", "label": "Opus 5.6", "thinking_options": _MODEL_THINKING},
                {"id": "claude-sonnet-5-6", "label": "Sonnet 5.6", "thinking_options": _MODEL_THINKING},
            ],
            "modes": [{"id": "default", "label": "Default"}, {"id": "plan", "label": "Plan"}],
            "thinking_options": _THINKING,
            "status": _status(),
            "capabilities": _caps(),
        },
        {
            "id": "codex",
            "label": "Codex",
            "extends": "codex",
            "models": [{"id": "gpt-6-luna", "label": "GPT-6 Luna", "thinking_options": _MODEL_THINKING}],
            "modes": [{"id": "read-only", "label": "Read only"}],
            "thinking_options": _THINKING,
            "status": _status(),
            "capabilities": _caps(),
        },
        {
            "id": "antigravity",
            "label": "Antigravity",
            "extends": "antigravity",
            "models": [],
            "modes": [{"id": "default", "label": "Default"}],
            "thinking_options": _THINKING,
            "status": _status(),
            "capabilities": _caps(images=False, structured_output="prompted", streaming=False),
        },
    ]


def _custom(
    provider_id: str,
    label: str | None = None,
    *,
    extends: str = "acp",
    description: str = "Custom ACP agent",
) -> dict:
    return {
        "id": provider_id,
        "label": label or provider_id,
        "extends": extends,
        "description": description,
        "models": [
            {
                "id": f"{provider_id}-model",
                "label": f"{provider_id} Model",
                "thinking_options": _MODEL_THINKING,
            }
        ],
        "modes": [{"id": "default", "label": "Default"}],
        "thinking_options": _THINKING,
        "status": _status(),
        "capabilities": _caps(),
    }


def _install_catalog(monkeypatch, catalog) -> None:
    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", lambda: catalog)


def _fail_daemon(monkeypatch, error: Exception) -> None:
    def load():
        raise error

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", load)


def _providers(client) -> list[dict]:
    response = client.get("/api/settings/agent-providers")
    assert response.status_code == 200, response.text
    return response.json()["providers"]


def _provider(client, provider_id: str) -> dict:
    return next(provider for provider in _providers(client) if provider["provider_id"] == provider_id)


@pytest.mark.usefixtures("configured_platform_provider")
def test_hosted_lists_only_pi_and_never_calls_daemon(monkeypatch, unified_authenticated_client):
    def boom():
        raise AssertionError("hosted edition must not access the daemon")

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", boom)

    providers = _providers(unified_authenticated_client)

    assert [provider["provider_id"] for provider in providers] == ["pi"]
    pi = providers[0]
    assert pi["label"] == "Pi"
    assert pi["description"] == ""
    assert pi["extends"] == "pi"
    assert pi["enabled"] is True
    assert pi["available"] is True
    assert pi["unavailable_reason"] == ""
    assert pi["unavailable_code"] == ""
    assert [(model["id"], model["endpoint_id"]) for model in pi["models"]] == [
        (model_id, "builtin") for model_id in ["gpt-4o-mini", "claude-opus-5-5", "gpt-6-luna"]
    ]
    assert all(
        model["label"] == model["id"]
        and model["hidden"] is False
        and model["added"] is False
        and model["thinking_options"]
        == [{"id": effort, "label": effort} for effort in supported_efforts(model["id"])]
        for model in pi["models"]
    )
    assert pi["modes"] == []
    assert pi["thinking_options"] == []
    assert pi["capabilities"] == {
        "images": True,
        "structured_output": "native",
        "streaming": True,
        "sessions": True,
    }
    assert get_agent_provider(UNIFIED_TEST_USER_CLERK_ID, "pi").provider_id == "pi"
    assert get_agent_provider(UNIFIED_TEST_USER_CLERK_ID, "claude") is None


@pytest.mark.usefixtures("self_hosted_edition")
def test_self_hosted_lists_builtins_then_custom_acp_sorted_by_id(monkeypatch, unified_authenticated_client):
    catalog = [
        _custom("zeta", "Zeta Agent"),
        *_catalog(),
        _custom("alpha", "Alpha Agent"),
        _custom("beta", "Beta Agent", description=""),
    ]
    _install_catalog(monkeypatch, catalog)

    providers = _providers(unified_authenticated_client)

    assert [provider["provider_id"] for provider in providers] == [
        "pi",
        "claude",
        "codex",
        "antigravity",
        "alpha",
        "beta",
        "zeta",
    ]
    by_id = {provider["provider_id"]: provider for provider in providers}
    claude = by_id["claude"]
    assert claude["label"] == "Claude Code"
    assert claude["description"] == ""
    assert claude["extends"] == "claude"
    assert claude["enabled"] is True
    assert claude["available"] is True
    assert claude["unavailable_reason"] == ""
    assert claude["unavailable_code"] == ""
    assert by_id["pi"]["description"] == ""
    assert by_id["codex"]["description"] == ""
    assert by_id["antigravity"]["description"] == ""
    assert claude["capabilities"] == {
        "images": True,
        "structured_output": "native",
        "streaming": True,
        "sessions": True,
    }
    assert by_id["antigravity"]["capabilities"] == {
        "images": False,
        "structured_output": "prompted",
        "streaming": False,
        "sessions": True,
    }
    assert claude["modes"] == [{"id": "default", "label": "Default"}, {"id": "plan", "label": "Plan"}]
    assert claude["thinking_options"] == _THINKING
    assert [model["id"] for model in claude["models"]] == ["claude-opus-5-6", "claude-sonnet-5-6"]
    assert claude["models"][0]["thinking_options"] == _MODEL_THINKING
    assert claude["models"][0]["added"] is False
    assert claude["models"][0]["hidden"] is False
    assert by_id["antigravity"]["models"] == []
    alpha = by_id["alpha"]
    assert alpha["label"] == "Alpha Agent"
    assert alpha["description"] == "Custom ACP agent"
    assert alpha["extends"] == "acp"
    assert alpha["available"] is True
    assert alpha["unavailable_code"] == ""
    assert by_id["beta"]["description"] == ""
    assert [model["id"] for model in alpha["models"]] == ["alpha-model"]

    updated = unified_authenticated_client.put(
        "/api/settings/agent-providers/alpha",
        json={"hidden_models": ["alpha-model"], "additional_models": ["alpha-extra"]},
    )
    assert updated.status_code == 200, updated.text
    assert [(model["id"], model["hidden"], model["added"]) for model in updated.json()["models"]] == [
        ("alpha-model", True, False),
        ("alpha-extra", False, True),
    ]


@pytest.mark.usefixtures("self_hosted_edition")
def test_daemon_offline_lists_builtins_unavailable_with_added_models(
    monkeypatch, unified_authenticated_client
):
    error = AgentProviderError(
        "provider_unavailable",
        "The Skiplec daemon is not running at http://daemon.test.",
    )
    _fail_daemon(monkeypatch, error)
    profile_store.save_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        profile_store.ProviderSettings(
            enabled=False,
            hidden_models=("ghost",),
            additional_models=("my-model",),
        ),
    )

    providers = _providers(unified_authenticated_client)

    assert [provider["provider_id"] for provider in providers] == ["pi", "claude", "codex", "antigravity"]
    by_id = {provider["provider_id"]: provider for provider in providers}
    assert by_id["pi"]["available"] is True
    claude = by_id["claude"]
    assert claude["available"] is False
    assert claude["enabled"] is False
    assert claude["unavailable_reason"] == str(error)
    assert claude["unavailable_code"] == "provider_unavailable"
    assert claude["models"] == [
        {
            "id": "my-model",
            "label": "my-model",
            "endpoint_id": "",
            "thinking_options": [],
            "hidden": False,
            "added": True,
        }
    ]
    assert claude["capabilities"]["sessions"] is False
    assert claude["modes"] == []
    assert claude["thinking_options"] == []
    codex = by_id["codex"]
    assert codex["available"] is False
    assert codex["enabled"] is True
    assert codex["unavailable_code"] == "provider_unavailable"
    assert codex["models"] == []
    assert "not running" in codex["unavailable_reason"]
    assert by_id["antigravity"]["available"] is False


@pytest.mark.usefixtures("self_hosted_edition")
def test_daemon_timeout_marks_external_unavailable(monkeypatch, unified_authenticated_client):
    error = AgentProviderError(
        "timeout",
        "Timed out waiting for the Skiplec daemon at http://daemon.test.",
    )
    _fail_daemon(monkeypatch, error)

    providers = _providers(unified_authenticated_client)

    for provider in providers:
        if provider["provider_id"] == "pi":
            assert provider["available"] is True
        else:
            assert provider["available"] is False
            assert provider["unavailable_code"] == "timeout"
            assert "Timed out waiting for the Skiplec daemon" in provider["unavailable_reason"]


@pytest.mark.usefixtures("self_hosted_edition")
@pytest.mark.parametrize(
    "bad_descriptor",
    [
        {
            "id": "claude",
            "label": "Claude Code",
            "extends": "claude",
            "models": "not-an-array",
            "modes": [],
            "thinking_options": [],
        },
        _custom("claude", "Fake Claude"),
        _custom("weird", "Weird", extends="other"),
        {
            **_catalog()[1],
            "status": None,
        },
        {
            **_catalog()[1],
            "capabilities": None,
        },
        {
            **_catalog()[1],
            "capabilities": {"images": True, "structured_output": "other", "streaming": True},
        },
        {
            **_catalog()[1],
            "capabilities": {
                "images": True,
                "structured_output": "native",
                "streaming": True,
                "sessions": "yes",
            },
        },
    ],
)
def test_malformed_catalog_marks_external_unavailable_and_logs(
    monkeypatch, unified_authenticated_client, bad_descriptor
):
    warnings: list[str] = []
    monkeypatch.setattr(
        agent_provider_registry.logger,
        "warning",
        lambda message, *args: warnings.append(str(message) % args if args else str(message)),
    )
    _install_catalog(monkeypatch, [bad_descriptor])

    providers = _providers(unified_authenticated_client)

    assert [provider["provider_id"] for provider in providers] == ["pi", "claude", "codex", "antigravity"]
    for provider in providers:
        if provider["provider_id"] == "pi":
            continue
        assert provider["available"] is False
        assert provider["unavailable_code"] == "invalid_catalog"
        assert "invalid provider catalog" in provider["unavailable_reason"]
    assert warnings and "Invalid provider catalog" in warnings[0]


@pytest.mark.usefixtures("self_hosted_edition")
@pytest.mark.parametrize(
    "code",
    [
        "provider_unavailable",
        "timeout",
        "unauthorized",
        "provider_catalog_missing",
        "protocol_version_mismatch",
        "rate_limited",
    ],
)
def test_daemon_error_codes_are_reported_as_unavailable_code(
    monkeypatch, unified_authenticated_client, code
):
    error = AgentProviderError(code, f"daemon failure: {code}")
    _fail_daemon(monkeypatch, error)

    for provider in _providers(unified_authenticated_client):
        if provider["provider_id"] == "pi":
            assert provider["available"] is True
            assert provider["unavailable_code"] == ""
        else:
            assert provider["available"] is False
            assert provider["unavailable_code"] == code
            assert provider["unavailable_reason"] == str(error)


@pytest.mark.usefixtures("self_hosted_edition")
def test_catalog_missing_builtin_provider_reports_not_reported(
    monkeypatch, unified_authenticated_client
):
    _install_catalog(monkeypatch, _catalog()[:2])

    by_id = {
        provider["provider_id"]: provider
        for provider in _providers(unified_authenticated_client)
    }

    assert by_id["claude"]["available"] is True
    assert by_id["claude"]["unavailable_code"] == ""
    assert by_id["codex"]["available"] is True
    antigravity = by_id["antigravity"]
    assert antigravity["available"] is False
    assert antigravity["unavailable_code"] == "not_reported"
    assert "does not report Agent Provider 'antigravity'" in antigravity["unavailable_reason"]


@pytest.mark.usefixtures("self_hosted_edition")
def test_pi_models_come_from_enabled_endpoints(monkeypatch, unified_authenticated_client):
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=True))
    _install_catalog(monkeypatch, _catalog())

    def create_endpoint(endpoint_id: str, model_ids: list[str]) -> None:
        response = unified_authenticated_client.post(
            "/api/config/endpoints",
            json={
                "endpoint_id": endpoint_id,
                "display_name": endpoint_id.title(),
                "driver": "openai_chat",
                "base_url": "https://api.example.com/v1",
                "models_url": "",
                "api_key": "sk-secret-abcd1234",
                "default_model": model_ids[0],
                "model_ids": model_ids,
                "is_active": False,
            },
        )
        assert response.status_code == 200, response.text

    create_endpoint("first", ["shared", "only-first"])
    create_endpoint("second", ["hidden-model"])
    create_endpoint("third", ["shared"])
    disabled = unified_authenticated_client.post(
        "/api/config/endpoints/second/enabled", json={"enabled": False}
    )
    assert disabled.status_code == 200, disabled.text

    pi = _provider(unified_authenticated_client, "pi")
    entries = [(model["id"], model["endpoint_id"]) for model in pi["models"]]

    assert ("shared", "first") in entries
    assert ("only-first", "first") in entries
    assert ("shared", "third") in entries
    assert all(endpoint_id != "second" for _, endpoint_id in entries)
    assert all(model["id"] != "hidden-model" for model in pi["models"])
    assert sum(1 for model_id, _ in entries if model_id == "shared") == 2
    assert all(model["endpoint_id"] and model["hidden"] is False and model["added"] is False for model in pi["models"])


@pytest.mark.usefixtures("self_hosted_edition")
def test_hidden_and_additional_models_apply_and_persist(monkeypatch, unified_authenticated_client):
    _install_catalog(monkeypatch, _catalog())

    response = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude",
        json={
            "hidden_models": [" claude-opus-5-6 ", "daemon-offline", "claude-opus-5-6"],
            "additional_models": ["my-model", "claude-opus-5-6", "my-model"],
        },
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["enabled"] is True
    assert [(model["id"], model["hidden"], model["added"]) for model in body["models"]] == [
        ("claude-opus-5-6", True, False),
        ("claude-sonnet-5-6", False, False),
        ("my-model", False, True),
    ]
    assert body["models"][0]["thinking_options"] == _MODEL_THINKING
    added = body["models"][-1]
    assert added["label"] == "my-model"
    assert added["thinking_options"] == _THINKING
    stored = profile_store.list_provider_settings(settings.LOCAL_USER_CLERK_ID)["claude"]
    assert stored == profile_store.ProviderSettings(
        enabled=True,
        hidden_models=("claude-opus-5-6", "daemon-offline"),
        additional_models=("my-model", "claude-opus-5-6"),
    )
    listed = _provider(unified_authenticated_client, "claude")
    assert [(model["id"], model["hidden"], model["added"]) for model in listed["models"]] == [
        ("claude-opus-5-6", True, False),
        ("claude-sonnet-5-6", False, False),
        ("my-model", False, True),
    ]

    updated = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude", json={"enabled": False}
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["enabled"] is False
    assert [(model["id"], model["hidden"], model["added"]) for model in updated.json()["models"]] == [
        ("claude-opus-5-6", True, False),
        ("claude-sonnet-5-6", False, False),
        ("my-model", False, True),
    ]
    stored_after_enable = profile_store.list_provider_settings(settings.LOCAL_USER_CLERK_ID)["claude"]
    assert stored_after_enable == profile_store.ProviderSettings(
        enabled=False,
        hidden_models=("claude-opus-5-6", "daemon-offline"),
        additional_models=("my-model", "claude-opus-5-6"),
    )

    cleared = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude", json={"additional_models": []}
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["enabled"] is False
    assert [model["id"] for model in cleared.json()["models"]] == [
        "claude-opus-5-6",
        "claude-sonnet-5-6",
    ]
    assert cleared.json()["models"][0]["hidden"] is True


@pytest.mark.usefixtures("self_hosted_edition")
def test_removing_added_model_clears_hidden_only_when_absent_from_catalog(
    monkeypatch, unified_authenticated_client
):
    _install_catalog(monkeypatch, _catalog())
    profile_store.save_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        profile_store.ProviderSettings(
            hidden_models=("my-model", "claude-opus-5-6"),
            additional_models=("my-model", "claude-opus-5-6"),
        ),
    )

    removed = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude", json={"additional_models": []}
    )

    assert removed.status_code == 200, removed.text
    stored = profile_store.list_provider_settings(settings.LOCAL_USER_CLERK_ID)["claude"]
    assert stored.hidden_models == ("claude-opus-5-6",)
    assert stored.additional_models == ()
    assert [(model["id"], model["hidden"], model["added"]) for model in removed.json()["models"]] == [
        ("claude-opus-5-6", True, False),
        ("claude-sonnet-5-6", False, False),
    ]

    readded = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude", json={"additional_models": ["my-model"]}
    )
    assert readded.status_code == 200, readded.text
    my_model = next(model for model in readded.json()["models"] if model["id"] == "my-model")
    assert my_model["hidden"] is False
    assert my_model["added"] is True


@pytest.mark.usefixtures("self_hosted_edition")
def test_removing_added_model_clears_hidden_when_daemon_is_offline(monkeypatch):
    _fail_daemon(monkeypatch, AgentProviderError("provider_unavailable", "offline"))
    profile_store.save_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        profile_store.ProviderSettings(
            hidden_models=("my-model", "other-hidden"),
            additional_models=("my-model", "keep-model"),
        ),
    )

    provider = update_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        additional_models=["keep-model"],
    )

    stored = profile_store.list_provider_settings(settings.LOCAL_USER_CLERK_ID)["claude"]
    assert stored.hidden_models == ("other-hidden",)
    assert stored.additional_models == ("keep-model",)
    assert [model.id for model in provider.models] == ["keep-model"]
    assert provider.available is False
    assert provider.unavailable_code == "provider_unavailable"


@pytest.mark.usefixtures("self_hosted_edition")
def test_update_validation_and_unknown_provider_errors(monkeypatch, unified_authenticated_client):
    _install_catalog(monkeypatch, _catalog())

    unknown = unified_authenticated_client.put(
        "/api/settings/agent-providers/missing", json={"enabled": False}
    )
    assert unknown.status_code == 404
    pi_response = unified_authenticated_client.put(
        "/api/settings/agent-providers/pi", json={"hidden_models": []}
    )
    assert pi_response.status_code == 422
    assert "Endpoint settings" in pi_response.json()["detail"]

    invalid_bodies = [
        {"hidden_models": [""]},
        {"hidden_models": ["   "]},
        {"hidden_models": ["x" * 257]},
        {"hidden_models": [f"m{index}" for index in range(201)]},
        {"additional_models": ["ok", ""]},
        {"additional_models": ["x" * 257]},
        {"additional_models": [f"m{index}" for index in range(201)]},
        {"enabled": "maybe"},
    ]
    for body in invalid_bodies:
        response = unified_authenticated_client.put("/api/settings/agent-providers/claude", json=body)
        assert response.status_code == 422, (body, response.text)

    with pytest.raises(LookupError):
        update_provider_settings(settings.LOCAL_USER_CLERK_ID, "missing", enabled=False)
    with pytest.raises(ValueError):
        update_provider_settings(settings.LOCAL_USER_CLERK_ID, "pi", hidden_models=[])
    with pytest.raises(ValueError):
        update_provider_settings(settings.LOCAL_USER_CLERK_ID, "claude", hidden_models=[""])
    with pytest.raises(ValueError):
        update_provider_settings(settings.LOCAL_USER_CLERK_ID, "claude", additional_models=["x" * 257])
    with pytest.raises(ValueError):
        update_provider_settings(
            settings.LOCAL_USER_CLERK_ID,
            "claude",
            additional_models=[f"m{index}" for index in range(201)],
        )

    trimmed = update_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "codex",
        additional_models=[f"  {'x' * 256}  ", "y"],
    )
    assert [model.id for model in trimmed.models if model.added] == ["x" * 256, "y"]


def test_hosted_update_rejects_pi_and_unknown_provider(unified_authenticated_client):
    pi_response = unified_authenticated_client.put(
        "/api/settings/agent-providers/pi", json={"additional_models": ["x"]}
    )
    assert pi_response.status_code == 422
    unknown = unified_authenticated_client.put(
        "/api/settings/agent-providers/claude", json={"enabled": False}
    )
    assert unknown.status_code == 404


def test_requires_authentication(monkeypatch):
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/settings/agent-providers").status_code == 401
        assert (
            anonymous.put("/api/settings/agent-providers/claude", json={"enabled": False}).status_code
            == 401
        )


@pytest.mark.usefixtures("self_hosted_edition")
def test_unavailable_status_keeps_known_models_and_reports_reason(monkeypatch, unified_authenticated_client):
    catalog = _catalog()
    catalog[0]["status"] = _status(
        False,
        "not_signed_in",
        "Claude Code is not signed in. Run `claude login` on the host, then retry.",
    )
    catalog[0]["capabilities"] = _caps(images=False, structured_output="prompted", streaming=False)
    _install_catalog(monkeypatch, catalog)

    claude = _provider(unified_authenticated_client, "claude")

    assert claude["available"] is False
    assert claude["unavailable_code"] == "not_signed_in"
    assert claude["unavailable_reason"].startswith("Claude Code is not signed in.")
    assert [model["id"] for model in claude["models"]] == ["claude-opus-5-6", "claude-sonnet-5-6"]
    assert claude["capabilities"] == {
        "images": False,
        "structured_output": "prompted",
        "streaming": False,
        "sessions": True,
    }


@pytest.mark.usefixtures("self_hosted_edition")
def test_require_agent_model_checks_provider_enabled_status_and_model(monkeypatch):
    _install_catalog(monkeypatch, _catalog())

    resolved = require_agent_model(
        settings.LOCAL_USER_CLERK_ID, "agent:claude", "claude-opus-5-6"
    )
    assert resolved.provider_id == "claude"
    assert resolved.label == "Claude Code"

    with pytest.raises(AgentProviderError) as unknown:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:missing", None)
    assert unknown.value.code == "provider_unknown"
    assert "Settings" in str(unknown.value)

    with pytest.raises(AgentProviderError) as missing_model:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:claude", "ghost")
    assert missing_model.value.code == "model_unavailable"
    assert "ghost" in str(missing_model.value)

    with pytest.raises(AgentProviderError) as empty_model:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:claude", "")
    assert empty_model.value.code == "model_unavailable"

    profile_store.save_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        profile_store.ProviderSettings(hidden_models=("claude-opus-5-6",)),
    )
    with pytest.raises(AgentProviderError) as hidden:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:claude", "claude-opus-5-6")
    assert hidden.value.code == "model_unavailable"

    profile_store.save_provider_settings(
        settings.LOCAL_USER_CLERK_ID,
        "claude",
        profile_store.ProviderSettings(enabled=False),
    )
    with pytest.raises(AgentProviderError) as disabled:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:claude", "claude-opus-5-6")
    assert disabled.value.code == "provider_disabled"

    catalog = _catalog()
    catalog[1]["status"] = _status(False, "not_installed", "Codex is not installed. Install it and retry.")
    _install_catalog(monkeypatch, catalog)
    with pytest.raises(AgentProviderError) as unavailable:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:codex", "gpt-6-luna")
    assert unavailable.value.code == "not_installed"
    assert "not installed" in str(unavailable.value)


@pytest.mark.usefixtures("self_hosted_edition")
def test_a_custom_provider_reports_the_daemon_failure_while_the_daemon_is_down(monkeypatch):
    offline = AgentProviderError("provider_unavailable", "The Skiplec daemon is not running. Start it on the host.")
    _fail_daemon(monkeypatch, offline)

    with pytest.raises(AgentProviderError) as failure:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:opencode", "some-model")

    assert failure.value.code == "provider_unavailable"
    assert str(failure.value) == str(offline)


def test_require_agent_model_rejects_agent_sources_in_hosted_edition():
    with pytest.raises(AgentProviderError) as exc:
        require_agent_model(settings.LOCAL_USER_CLERK_ID, "agent:codex", "gpt-6-luna")
    assert exc.value.code == "provider_unknown"
    assert exc.value.status_code == 422


@pytest.mark.usefixtures("self_hosted_edition")
def test_agent_unsupported_reason_names_the_capability_and_next_step(monkeypatch):
    catalog = _catalog()
    catalog[0]["capabilities"] = _caps(images=False)
    _install_catalog(monkeypatch, catalog)

    claude = get_agent_provider(settings.LOCAL_USER_CLERK_ID, "claude")
    codex = get_agent_provider(settings.LOCAL_USER_CLERK_ID, "codex")

    assert agent_unsupported_reason(claude, Capability.CHAT) == ""
    assert agent_unsupported_reason(claude, Capability.SESSION) == ""
    tools = agent_unsupported_reason(claude, Capability.TOOLS)
    assert "Claude Code is not supported for this step yet" in tools
    assert "API model" in tools
    vision = agent_unsupported_reason(claude, Capability.VISION)
    assert "Claude Code does not accept images" in vision
    assert "Pi model" in vision
    assert agent_unsupported_reason(codex, Capability.VISION) == ""


@pytest.mark.usefixtures("self_hosted_edition")
def test_missing_sessions_capability_blocks_conversations_with_daemon_update_reason(monkeypatch):
    catalog = _catalog()
    for descriptor in catalog:
        descriptor["capabilities"] = _caps(sessions=None)
    _install_catalog(monkeypatch, catalog)

    claude = get_agent_provider(settings.LOCAL_USER_CLERK_ID, "claude")
    codex = get_agent_provider(settings.LOCAL_USER_CLERK_ID, "codex")

    assert claude.capabilities.sessions is False
    assert codex.capabilities.sessions is False
    reason = agent_unsupported_reason(claude, Capability.SESSION)
    assert reason == (
        "Claude Code needs a newer Skiplec daemon to hold a conversation. "
        "Update Skiplec on the computer that runs the daemon and restart the daemon, "
        "or choose another model."
    )
    assert agent_unsupported_reason(claude, Capability.CHAT) == ""
    assert "this step runs in Skiplec's built-in agent" in agent_unsupported_reason(claude, Capability.TOOLS)
