"""Edition matrix for provider authorization.

The hosted edition serves the administrator-managed built-in provider only: regular
users pick from its model list, configuration stays hidden from them, and an
unconfigured built-in provider fails calls with a clear service error before any
model request or billing. The self-hosted edition keeps user-brought providers free.
"""

import socket
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import PlatformProviderConfig, TokenTransaction
from app.llm import endpoint_config_service as pcs
from app.llm.endpoint_config_service import (
    BUILTIN_ENDPOINT_ID,
    EndpointRuntimeConfig,
    get_endpoint_config,
)

PLATFORM_SAVE_BODY = {
    "endpoint_id": BUILTIN_ENDPOINT_ID,
    "display_name": "内置",
    "driver": "openai_chat",
    "base_url": "https://api.example.com/v1",
    "models_url": "",
    "api_key": "sk-admin-key-123456",
    "default_model": "gpt-4o-mini",
    "model_ids": ["gpt-4o-mini"],
}


@pytest.fixture(autouse=True)
def keep_default_unconfigured_state():
    """Each test starts from the real unconfigured hosted edition; platform rows written
    during a test are removed afterwards so the default state stays untouched."""
    yield
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()


def _save_platform(client, **overrides):
    body = {**PLATFORM_SAVE_BODY, **overrides}
    # The save route resolves the base URL host; tests pin the resolver.
    with patch(
        "socket.getaddrinfo",
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
    ):
        return client.post("/api/config/endpoints", json=body)


def test_hosted_regular_user_sees_only_the_builtin_provider_with_hidden_admin_fields(
    unified_authenticated_client, configured_platform_provider
):
    response = unified_authenticated_client.get("/api/config/endpoints")

    assert response.status_code == 200
    payload = response.json()
    assert [provider["endpoint_id"] for provider in payload["endpoints"]] == [BUILTIN_ENDPOINT_ID]
    builtin = payload["endpoints"][0]
    assert builtin["display_name"] == "内置"
    assert builtin["is_system"] is True
    assert builtin["model_ids"] == configured_platform_provider["model_ids"]
    # Administrator-managed fields stay hidden from regular users.
    assert builtin["base_url"] == ""
    assert builtin["models_url"] == ""
    assert builtin["api_key_configured"] is False
    assert builtin["api_key_hint"] == ""
    assert builtin["max_output_tokens"] is None


def test_hosted_delete_disable_and_order_keep_the_builtin_provider(
    unified_authenticated_client, provider_admin, configured_platform_provider
):
    deleted = unified_authenticated_client.delete("/api/config/endpoints/builtin")
    assert deleted.status_code == 400

    disabled = unified_authenticated_client.post(
        "/api/config/endpoints/builtin/enabled", json={"enabled": False}
    )
    assert disabled.status_code == 200
    assert disabled.json()["endpoint_id"] == BUILTIN_ENDPOINT_ID
    assert disabled.json()["enabled"] is True

    reordered = unified_authenticated_client.put(
        "/api/config/endpoints/order", json={"endpoint_ids": [BUILTIN_ENDPOINT_ID]}
    )
    assert reordered.status_code == 200
    payload = reordered.json()
    assert payload["active_endpoint_id"] == BUILTIN_ENDPOINT_ID
    assert [entry["endpoint_id"] for entry in payload["endpoints"]] == [BUILTIN_ENDPOINT_ID]


def test_hosted_regular_user_cannot_save_providers(unified_authenticated_client, configured_platform_provider):
    response = unified_authenticated_client.post("/api/config/endpoints", json=PLATFORM_SAVE_BODY)

    assert response.status_code == 403


def test_hosted_regular_user_cannot_probe_the_platform_provider(
    unified_authenticated_client, configured_platform_provider
):
    response = unified_authenticated_client.post("/api/config/endpoints/builtin/test", json={"model": "gpt-4o-mini"})

    assert response.status_code == 403


def test_admin_configures_the_builtin_provider_and_sees_the_admin_fields(unified_authenticated_client, provider_admin):
    response = _save_platform(unified_authenticated_client)

    assert response.status_code == 200, response.text
    builtin = response.json()
    assert builtin["endpoint_id"] == BUILTIN_ENDPOINT_ID
    assert builtin["display_name"] == "内置"
    assert builtin["base_url"] == "https://api.example.com/v1"
    assert builtin["api_key_configured"] is True
    assert builtin["api_key_hint"] == "3456"
    assert builtin["max_output_tokens"] == 32768
    assert "api_key" not in builtin


def test_admin_sets_and_keeps_the_platform_max_output_tokens(unified_authenticated_client, provider_admin):
    response = _save_platform(unified_authenticated_client, max_output_tokens=2048)
    assert response.status_code == 200, response.text
    assert response.json()["max_output_tokens"] == 2048

    kept = _save_platform(unified_authenticated_client, api_key=None, base_url="https://api.example.com/v2")
    assert kept.status_code == 200, kept.text
    assert kept.json()["max_output_tokens"] == 2048
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        assert row is not None and row.max_output_tokens == 2048


@pytest.mark.parametrize("value", [0, -1, 1_000_001])
def test_admin_max_output_tokens_must_stay_in_range(unified_authenticated_client, provider_admin, value):
    response = _save_platform(unified_authenticated_client, max_output_tokens=value)

    assert response.status_code == 422


def test_admin_save_without_a_key_keeps_the_stored_key(unified_authenticated_client, provider_admin):
    assert _save_platform(unified_authenticated_client).status_code == 200

    response = _save_platform(unified_authenticated_client, api_key=None, base_url="https://api.example.com/v2")

    assert response.status_code == 200
    builtin = response.json()
    assert builtin["base_url"] == "https://api.example.com/v2"
    assert builtin["api_key_configured"] is True
    assert builtin["api_key_hint"] == "3456"


def test_admin_cannot_create_other_providers_in_the_hosted_edition(unified_authenticated_client, provider_admin):
    response = _save_platform(unified_authenticated_client, endpoint_id="custom", display_name="Custom")

    assert response.status_code == 400


def test_a_different_regular_user_uses_the_model_the_administrator_configured(
    unified_authenticated_client, provider_admin, created_test_user
):
    assert _save_platform(unified_authenticated_client).status_code == 200

    other_clerk_id = f"clerk_{created_test_user}"
    config = get_endpoint_config(other_clerk_id, "dmxapi", "gpt-4o-mini")

    assert config.endpoint_id == BUILTIN_ENDPOINT_ID
    assert config.base_url == "https://api.example.com/v1"
    assert config.api_key == "sk-admin-key-123456"


def test_a_regular_user_cannot_use_a_model_outside_the_administrator_list(
    unified_authenticated_client, provider_admin, created_test_user
):
    assert _save_platform(unified_authenticated_client).status_code == 200

    other_clerk_id = f"clerk_{created_test_user}"
    with pytest.raises(HTTPException) as exc_info:
        get_endpoint_config(other_clerk_id, "dmxapi", "model-the-admin-never-listed")

    assert exc_info.value.status_code == 403


def test_the_legacy_dmxapi_provider_id_resolves_to_the_builtin_provider(
    unified_authenticated_client, provider_admin, created_test_user
):
    assert _save_platform(unified_authenticated_client).status_code == 200

    from app.llm.endpoint_config_service import resolve_endpoint_for_user

    assert resolve_endpoint_for_user(f"clerk_{created_test_user}", "dmxapi") == BUILTIN_ENDPOINT_ID
    config = get_endpoint_config(f"clerk_{created_test_user}", "dmxapi", "gpt-4o-mini")
    assert config.endpoint_id == BUILTIN_ENDPOINT_ID


def test_unconfigured_platform_fails_chat_with_a_clear_error_and_no_billing(
    unified_authenticated_client,
):
    clerk_user_id = "clerk_testuser"
    with Session(engine) as session:
        before = {
            row.id
            for row in session.exec(
                select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id)
            ).all()
        }
    with (
        patch("app.gateway.core.PreparedChat.complete") as mock_complete,
        patch("app.chat.routes.get_chat_service_for_config") as mock_service,
    ):
        from uuid import uuid4

        from app.agent_sessions import runtime, store
        from app.llm.endpoint_config_service import ENDPOINT_NOT_CONFIGURED_DETAIL

        turn_id = uuid4().hex
        with patch.object(runtime, "dispatch_turn") as dispatch:
            response = unified_authenticated_client.post(
                f"/api/conversations/{uuid4()}/turns",
                json={
                    "model": "gpt-4o-mini",
                    "turn_id": turn_id,
                    "create": {},
                    "user_message": {"id": uuid4().hex, "content": "Hello"},
                },
            )
        assert response.status_code == 503, response.text
        assert ENDPOINT_NOT_CONFIGURED_DETAIL in response.text
        assert store.get(turn_id, clerk_user_id) is None
        dispatch.assert_not_called()
    assert mock_complete.call_count == 0
    assert mock_service.call_count == 0
    with Session(engine) as session:
        after = {
            row.id
            for row in session.exec(
                select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id)
            ).all()
        }
    assert after == before


def test_hosted_admin_test_connection_reports_the_unconfigured_state(unified_authenticated_client, provider_admin):
    response = unified_authenticated_client.post(
        "/api/config/endpoints/builtin/test",
        json=None,
    )

    # The shared app-level boundary answers every unconfigured platform with 503.
    assert response.status_code == 503
    assert "not configured" in response.json()["detail"]


def _store_platform_with_models_without_credentials():
    """An administrator-published model list whose key and base URL are still empty."""
    return pcs._upsert_platform_endpoint(
        driver="openai_chat",
        base_url="",
        models_url="",
        api_key=None,
        default_model="",
        model_ids=list(PLATFORM_SAVE_BODY["model_ids"]),
    )


def test_streaming_dispatch_names_an_unconfigured_platform_before_the_stream(
    unified_authenticated_client,
):
    """A platform row with a model list but no credentials answers the streaming
    request with the shared 503 before any SSE event or task work starts."""
    _store_platform_with_models_without_credentials()

    response = unified_authenticated_client.post(
        "/api/file_parser/generate-note-stream",
        data={"task_folder": "no-such-folder", "model": "gpt-4o-mini"},
    )

    assert response.status_code == 503, response.text
    assert "not configured" in response.json()["detail"]
    assert response.headers["content-type"].startswith("application/json")


@pytest.mark.usefixtures("provider_admin")
def test_streaming_dispatch_reports_the_unconfigured_platform_to_the_admin(
    unified_authenticated_client,
):
    """The administrator sees the same 503 on the stream entry: the platform key
    and base URL are administrator settings and are still empty."""
    _store_platform_with_models_without_credentials()

    response = unified_authenticated_client.post(
        "/api/file_parser/generate-note-stream",
        data={"task_folder": "no-such-folder", "model": "gpt-4o-mini"},
    )

    assert response.status_code == 503, response.text
    assert "not configured" in response.json()["detail"]


def test_queueing_dispatch_names_an_unconfigured_platform_before_the_task(
    unified_authenticated_client,
):
    """A queueing entry answers 503 instead of accepting the task with 202 when
    the platform has a model list but no credentials."""
    _store_platform_with_models_without_credentials()

    response = unified_authenticated_client.post(
        "/api/cheatsheets",
        json={"scope": {"type": "note", "id": "some-note"}, "model": "gpt-4o-mini"},
    )

    assert response.status_code == 503, response.text
    assert "not configured" in response.json()["detail"]


def test_unconfigured_platform_model_list_blocks_parse_models_with_the_service_error(
    unified_authenticated_client,
):
    from app.document_parsing.helpers import validate_user_model_access

    with pytest.raises(HTTPException) as exc_info:
        validate_user_model_access("user", "gpt-4o-mini", "note_generation", "")

    assert exc_info.value.status_code == 503
    assert "not configured" in exc_info.value.detail


def test_hosted_regular_user_model_check_accepts_the_administrator_list(
    unified_authenticated_client, provider_admin, created_test_user
):
    from app.document_parsing.helpers import validate_user_model_access

    assert _save_platform(unified_authenticated_client).status_code == 200
    # The configured model is accepted although the environment lists never mention it.
    validate_user_model_access("user", "gpt-4o-mini", "note_generation", "")
    with pytest.raises(HTTPException) as exc_info:
        validate_user_model_access("user", "env-only-model", "note_generation", "")
    assert exc_info.value.status_code == 403


@pytest.mark.parametrize("purpose", ["note_generation", "slide_parsing", "lecture_parsing"])
def test_self_hosted_model_check_accepts_any_endpoint_model(monkeypatch, purpose):
    from app.document_parsing.helpers import validate_user_model_access

    monkeypatch.setattr(settings, "APP_MODE", "local")

    validate_user_model_access("user", "any-model", purpose, "mine")


def test_self_hosted_edition_keeps_user_providers_and_free_calls(unified_authenticated_client, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "local")
    # Local mode resolves every request to the fixed local account.
    clerk_user_id = settings.LOCAL_USER_CLERK_ID
    body = {
        "endpoint_id": "mine",
        "display_name": "Mine",
        "driver": "openai_chat",
        "base_url": "http://localhost:11434/v1",
        "models_url": "",
        "api_key": "sk-local-key-123456",
        "default_model": "qwen:local",
        "model_ids": ["qwen:local"],
        "is_active": True,
    }
    save_response = unified_authenticated_client.post("/api/config/endpoints", json=body)
    assert save_response.status_code == 200

    config = get_endpoint_config(clerk_user_id, "mine", "qwen:local")
    assert config.endpoint_id == "mine"
    assert config.base_url == "http://localhost:11434/v1"
    assert config.api_key == "sk-local-key-123456"

    with Session(engine) as session:
        transactions = session.exec(
            select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id)
        ).all()
    assert transactions == []


def test_title_generation_reuses_the_turn_service_and_falls_back():
    """The title call reuses the chat turn's own service and its authorized model
    list; when every candidate fails, simple truncation answers."""
    from dataclasses import replace

    from app.chat.routes import TitleContext, _generate_title_with_fallback, _truncate_title

    config = EndpointRuntimeConfig(
        endpoint_id=BUILTIN_ENDPOINT_ID,
        display_name="内置",
        driver="openai_chat",
        base_url="https://api.example.com/v1",
        models_url="",
        api_key="sk-admin-key-123456",
        default_model="gpt-4o-mini",
        model_ids=["gpt-4o-mini", "claude-opus-5-5"],
        is_active=True,
        is_system=True,
    )
    service = MagicMock()
    service.generate_response.return_value = {"choices": [{"message": {"content": "Quantum Tunneling"}}]}
    ctx = TitleContext(service, config, lambda: True)
    title = _generate_title_with_fallback(ctx, "Explain quantum tunneling in silicon")
    assert title == "Quantum Tunneling"
    assert service.generate_response.call_args.kwargs["model"] == "gpt-4o-mini"

    failing = MagicMock()
    failing.generate_response.return_value = {"error": "model unavailable"}
    failing_ctx = replace(ctx, service=failing)
    assert _generate_title_with_fallback(failing_ctx, "Explain quantum tunneling in silicon") == _truncate_title(
        "Explain quantum tunneling in silicon"
    )
