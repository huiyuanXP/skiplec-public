"""Endpoint selection and unconfigured-service wording for both editions."""

import pytest
from sqlalchemy.exc import OperationalError
from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser
from app.gateway import endpoints as gateway_endpoints
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import resolve_chat_endpoint, resolve_stt_endpoint
from app.gateway.errors import EndpointNotConfiguredError, GatewayError, SttNotReadyError
from app.llm import endpoint_config_service as pcs
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    DispatchSelectionError,
    EndpointNotFoundError,
    EndpointRuntimeConfig,
    endpoint_not_configured_message,
    get_endpoint_config,
    resolve_endpoint_for_dispatch,
    resolve_endpoint_for_user,
)
from app.transcription import endpoint_stt_service

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

USER = settings.LOCAL_USER_CLERK_ID


@pytest.fixture(autouse=True)
def local_user(monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")
    with Session(engine) as session:
        if session.get(AuthUser, USER) is None:
            session.add(AuthUser(clerk_user_id=USER, username="local_user", role="user", token_balance=0.0))
            session.commit()
    yield
    from app.core.db_models import LLMProviderConfig

    with Session(engine) as session:
        for row in session.query(LLMProviderConfig).filter(LLMProviderConfig.clerk_user_id == USER).all():
            session.delete(row)
        session.commit()


@pytest.mark.parametrize(
    ("display_name", "expected"),
    [
        ("OpenRouter", "OpenRouter is not configured. Add its API key in Settings → Models."),
        ("My Endpoint", "My Endpoint is not configured. Add its API key in Settings → Models."),
        (None, "This endpoint is not configured. Add its API key in Settings → Models."),
    ],
)
def test_endpoint_not_configured_message_names_the_display_name(display_name, expected):
    assert endpoint_not_configured_message(display_name) == expected


def test_gateway_uses_the_endpoint_display_name_in_its_unconfigured_error(monkeypatch):
    config = EndpointRuntimeConfig(
        endpoint_id="mine",
        display_name="My Endpoint",
        driver="openai_chat",
        base_url="https://api.example/v1",
        models_url="",
        api_key="",
        default_model="m",
        model_ids=["m"],
        is_active=True,
    )
    monkeypatch.setattr("app.gateway.endpoints.get_endpoint_config", lambda *_args: config)

    with pytest.raises(EndpointNotConfiguredError) as exc_info:
        resolve_chat_endpoint(USER, "mine", "m")

    assert str(exc_info.value) == "My Endpoint is not configured. Add its API key in Settings → Models."


def test_missing_trashed_and_disabled_explicit_selections_share_messages_and_codes(store_endpoint):
    store_endpoint(USER, "old", display_name="Old Name", deleted_at=pcs._utc_now(), is_active=False)
    store_endpoint(USER, "mine", display_name="Mine", enabled=False)

    missing_message = "Endpoint 'gone' no longer exists. Choose another endpoint."
    trashed_message = "Endpoint 'Old Name' is in the Trash. Restore it or choose another endpoint."
    disabled_message = "Endpoint 'Mine' is disabled. Enable it or choose another endpoint."

    with pytest.raises(EndpointNotFoundError) as exc_info:
        get_endpoint_config(USER, "gone")
    assert str(exc_info.value) == missing_message
    assert exc_info.value.code == "endpoint_missing"
    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "gone", "m")
    assert (str(exc_info.value), exc_info.value.code) == (missing_message, "endpoint_missing")

    with pytest.raises(EndpointNotFoundError) as exc_info:
        get_endpoint_config(USER, "old")
    assert str(exc_info.value) == trashed_message
    assert exc_info.value.code == "endpoint_missing"
    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "old", "m")
    assert (str(exc_info.value), exc_info.value.code) == (trashed_message, "endpoint_missing")

    with pytest.raises(EndpointNotFoundError) as exc_info:
        get_endpoint_config(USER, "mine")
    assert str(exc_info.value) == disabled_message
    assert exc_info.value.code == "endpoint_disabled"
    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "mine", "m")
    assert (str(exc_info.value), exc_info.value.code) == (disabled_message, "endpoint_disabled")


def test_resolve_endpoint_for_user_validates_explicit_choices(store_endpoint):
    store_endpoint(USER, "mine", model_ids=["m"], is_active=True, api_key="key")
    store_endpoint(USER, "old", display_name="Old Name", deleted_at=pcs._utc_now(), is_active=False)
    store_endpoint(USER, "off", display_name="Off", enabled=False)

    assert resolve_endpoint_for_user(USER, "") == ""
    assert resolve_endpoint_for_user(USER, "mine") == "mine"
    for target, code, message in (
        ("gone", "endpoint_missing", "Endpoint 'gone' no longer exists. Choose another endpoint."),
        ("old", "endpoint_missing", "Endpoint 'Old Name' is in the Trash. Restore it or choose another endpoint."),
        ("off", "endpoint_disabled", "Endpoint 'Off' is disabled. Enable it or choose another endpoint."),
    ):
        with pytest.raises(DispatchSelectionError) as exc_info:
            resolve_endpoint_for_user(USER, target)
        assert (str(exc_info.value), exc_info.value.code, exc_info.value.endpoint_id) == (
            message,
            code,
            target,
        )


def test_dispatch_requires_the_model_on_the_selected_endpoint(store_endpoint):
    store_endpoint(USER, "mine", model_ids=["chosen"], is_active=True, api_key="key")

    assert resolve_endpoint_for_dispatch(USER, "mine", "chosen") == "mine"
    assert resolve_endpoint_for_dispatch(USER, "mine", None) == "mine"
    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "mine", "other")
    assert exc_info.value.code == "model_unavailable"
    assert str(exc_info.value) == "Model 'other' is unavailable on endpoint 'mine'. Choose another model."


def test_dispatch_omission_returns_the_current_default_without_checking_models(store_endpoint):
    assert resolve_endpoint_for_dispatch(USER, None, "any-model") == "openrouter"
    store_endpoint(USER, "mine", model_ids=["chosen"], is_active=True, api_key="key")

    assert resolve_endpoint_for_dispatch(USER, "", "not-on-the-list") == "mine"


def test_hosted_dispatch_checks_credentials_before_membership_and_canonicalizes(monkeypatch):
    monkeypatch.setattr(pcs.settings, "APP_MODE", "clerk")
    monkeypatch.setattr(pcs, "_is_admin", lambda _: True)
    endpoint = pcs._empty_builtin_endpoint()
    monkeypatch.setattr(pcs, "list_endpoint_configs", lambda _: [endpoint])

    with pytest.raises(BuiltinEndpointNotConfiguredError):
        resolve_endpoint_for_dispatch(USER, "dmxapi", "mapped")
    with pytest.raises(BuiltinEndpointNotConfiguredError):
        resolve_endpoint_for_dispatch(USER, None, "mapped")
    assert resolve_endpoint_for_dispatch(USER, "dmxapi", None) == "builtin"

    configured = pcs.replace(endpoint, base_url="https://example.test/v1", api_key="test", model_ids=["mapped"])
    monkeypatch.setattr(pcs, "list_endpoint_configs", lambda _: [configured])
    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "dmxapi", "not-listed")
    assert (exc_info.value.code, exc_info.value.endpoint_id) == ("model_unavailable", "builtin")
    assert resolve_endpoint_for_dispatch(USER, "", "not-listed") == ""


def test_hosted_regular_user_cannot_call_a_model_outside_the_platform_list(monkeypatch, configured_platform_provider):
    monkeypatch.setattr(pcs.settings, "APP_MODE", "clerk")
    monkeypatch.setattr(pcs, "_is_admin", lambda _: False)

    config = get_endpoint_config("clerk_other", "dmxapi", "gpt-4o-mini")
    assert config.endpoint_id == "builtin"
    with pytest.raises(Exception) as exc_info:
        get_endpoint_config("clerk_other", "dmxapi", "not-listed")
    assert getattr(exc_info.value, "status_code", None) == 403


def test_unexpected_provider_resolution_errors_keep_the_internal_detail_in_the_cause(monkeypatch):

    def fail_get_endpoint_config(*args, **kwargs):
        raise OperationalError(
            "SELECT llm_provider_configs.api_key FROM llm_provider_configs WHERE clerk_user_id = %(u)s",
            {"u": "local_user"},
            Exception('connection to server at "db" (10.0.0.5), port 5432 failed'),
        )

    monkeypatch.setattr(gateway_endpoints, "get_endpoint_config", fail_get_endpoint_config)

    with pytest.raises(GatewayError) as exc_info:
        gateway_endpoints.resolve_chat_endpoint(USER, None, "claude-opus-5-5")

    assert str(exc_info.value) == "Model gateway endpoint resolution failed"
    assert "10.0.0.5" not in str(exc_info.value)
    assert isinstance(exc_info.value.__cause__, OperationalError)


def test_self_hosted_transcription_without_settings_reports_not_ready(monkeypatch):
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: None)
    with pytest.raises(SttNotReadyError) as exc_info:
        endpoint_stt_service.transcribe_with_endpoint(
            "/nonexistent/audio.m4a", USER, attribution=CallAttribution("transcription")
        )
    assert exc_info.value.reason == "not_configured"
    assert str(exc_info.value) == (
        "Transcription is not set up. Choose a connection and model in Settings → Models → Transcription."
    )


def test_resolve_stt_endpoint_for_public_address_without_key_uses_endpoint_message(monkeypatch):
    config = EndpointRuntimeConfig(
        endpoint_id="whisper",
        display_name="My Whisper",
        driver="openai_chat",
        base_url="https://api.example.com/v1",
        models_url="",
        api_key="",
        default_model="whisper-large-v3",
        model_ids=[],
        is_active=True,
    )
    monkeypatch.setattr(gateway_endpoints, "get_endpoint_config", lambda *args: config)
    with pytest.raises(SttNotReadyError) as exc_info:
        resolve_stt_endpoint(USER, endpoint_id="whisper")
    assert exc_info.value.reason == "key_missing"
    assert str(exc_info.value) == endpoint_not_configured_message("My Whisper")
