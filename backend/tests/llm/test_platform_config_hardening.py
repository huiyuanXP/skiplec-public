"""Platform provider hardening: key/origin binding, the legacy alias and metered model probes."""

from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, LLMProviderConfig, TokenTransaction, UsageEvent
from app.llm import endpoint_config_service as pcs
from app.llm.gpt_handler import gpt_handler

# The administrator identity conftest's provider_admin fixture grants; it carries a token balance.
ADMIN_CLERK_ID = "clerk_testuser"


@pytest.fixture(autouse=True)
def deterministic_dns(monkeypatch):
    import socket

    original = socket.getaddrinfo

    def resolve(host, port, *args, **kwargs):
        if host in {"db-test", "object-storage-test", "redis-test", "localhost", "127.0.0.1"}:
            return original(host, port, *args, **kwargs)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)


def _clerk() -> str:
    return "clerk_regular"


def _save(**changes):
    body = {
        "driver": "openai_chat",
        "base_url": "https://platform.example/v1",
        "models_url": "",
        "api_key": None,
        "default_model": "",
        "model_ids": ["first"],
    }
    body.update(changes)
    return pcs._upsert_platform_endpoint(**body)


def test_blank_model_never_reaches_a_call(monkeypatch):
    row = pcs.PlatformProviderConfig(
        id=1,
        driver="openai_chat",
        base_url="https://platform.example/v1",
        api_key="platform-key",
        model_ids=["first", "second"],
        default_model="first",
    )
    monkeypatch.setattr(pcs, "_read_platform_row", lambda: row)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with patch("app.gateway.protocols.new_client") as transport:
        for blank in ("", "   "):
            with pytest.raises(HTTPException) as excinfo:
                pcs.get_endpoint_config(_clerk(), "builtin", blank)
            assert excinfo.value.status_code == 400
        # A padded model is a different identifier from the validated stripped name,
        # so the admission gate rejects it for admins and regular users alike.
        for padded in (" first", "first "):
            with pytest.raises(HTTPException) as excinfo:
                pcs.get_endpoint_config(_clerk(), "builtin", padded)
            assert excinfo.value.status_code == 400
    transport.assert_not_called()


def test_model_validation_uses_the_resolved_snapshot_only(monkeypatch):
    """The model is checked against the resolved configuration's own list; no second
    platform read can pair a validated model with a different endpoint."""
    row = pcs.PlatformProviderConfig(
        id=1,
        driver="openai_chat",
        base_url="https://platform.example/v1",
        api_key="platform-key",
        model_ids=["first", "second"],
        default_model="first",
    )
    monkeypatch.setattr(pcs, "_read_platform_row", lambda: row)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with patch.object(pcs, "_read_platform_row", wraps=pcs._read_platform_row) as read_row:
        with pytest.raises(HTTPException) as excinfo:
            pcs.get_endpoint_config(_clerk(), "builtin", "unlisted")
        assert excinfo.value.status_code == 403
        # One snapshot read for the resolution itself; the validation reuses it.
        assert read_row.call_count == 1


def test_platform_origin_change_requires_an_explicit_key_decision(configured_platform_provider):
    with pytest.raises(ValueError, match="same base URL origin"):
        _save(base_url="https://next.example/v1")
    # An explicit key decision unblocks the move.
    updated = _save(base_url="https://next.example/v1", api_key="")
    assert updated.api_key == ""


def test_clearing_the_platform_url_never_keeps_the_key_silently(configured_platform_provider):
    """A saved key outlives neither a cleared base URL: omitting the key is rejected,
    clearing it explicitly unconfigures the row."""
    with pytest.raises(ValueError, match="same base URL origin"):
        _save(base_url="")
    updated = _save(base_url="", api_key="")
    assert updated.api_key == "" and updated.base_url == ""


def test_models_url_requires_a_configured_base_url(configured_platform_provider):
    with pytest.raises(ValueError, match="base URL"):
        _save(base_url="", models_url="https://catalog.example/models")


def test_stale_default_model_leaves_the_default_seat(configured_platform_provider):
    updated = _save(default_model="gpt-6-luna", model_ids=["gpt-4o-mini"])
    assert updated.default_model == ""
    assert updated.model_ids == ["gpt-4o-mini"]


def test_unconfigured_platform_catalog_serves_stored_models_without_egress(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(pcs, "_read_platform_row", lambda: None)
    with patch("httpx.Client") as http_client:
        models = gpt_handler.list_models("clerk_regular", "builtin")
    assert models == []
    http_client.assert_not_called()


def test_hosted_admin_probes_with_the_platform_key(provider_admin, unified_authenticated_client, configured_platform_provider):
    """The platform row's key is the administrator's own credential, so the probe passes
    the gate, resolves the platform service once and reports the stub's success —
    with a deterministic stub, no outbound request ever happens."""
    prepared = MagicMock()
    prepared.complete.return_value = {"call_id": "call_test", "choices": [{"message": {"content": "OK"}}]}
    with (
        patch("app.gateway.catalog.protocols.list_models"),
        patch("app.gateway.catalog.prepare_chat_from_config", return_value=prepared) as resolve_service,
    ):
        response = unified_authenticated_client.post(
            "/api/config/endpoints/builtin/test", json={"model": "gpt-4o-mini"}
        )

    assert response.status_code == 200, response.text
    assert response.json()["success"] is True
    resolve_service.assert_called_once()
    prepared.complete.assert_called_once()
    assert prepared.complete.call_args.kwargs["max_tokens"] == 16


def test_legacy_platform_alias_resolves_everywhere(monkeypatch):
    row = pcs.PlatformProviderConfig(
        id=1,
        driver="openai_chat",
        base_url="https://platform.example/v1",
        api_key="platform-key",
        model_ids=["first", "second"],
        default_model="first",
    )
    monkeypatch.setattr(pcs, "_read_platform_row", lambda: row)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    # Call routing, catalogs and stored defaults share one meaning for the alias.
    assert pcs.canonical_endpoint_id("dmxapi") == "builtin"
    assert pcs.get_endpoint_config(_clerk(), "dmxapi").endpoint_id == "builtin"
    # A deterministic catalog stub answers the alias: no outbound request happens.
    with patch("app.gateway.catalog.protocols.list_models") as list_models:
        list_models.return_value = [
            {"id": "first", "name": "first"},
            {"id": "second", "name": "second"},
        ]
        assert gpt_handler.list_models(_clerk(), "dmxapi") == [
            {"id": "first", "name": "first"},
            {"id": "second", "name": "second"},
        ]
    list_models.assert_called_once()


def test_stored_default_on_the_legacy_alias_stays_effective(monkeypatch):
    row = pcs.PlatformProviderConfig(
        id=1,
        driver="openai_chat",
        base_url="https://platform.example/v1",
        api_key="platform-key",
        model_ids=["first", "second"],
        default_model="first",
    )
    monkeypatch.setattr(pcs, "_read_platform_row", lambda: row)
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    from app.llm.model_catalog import load_model_catalog
    from app.llm.model_defaults_service import _resolve
    from app.llm.profile_store import Profile
    from app.llm.purpose_registry import PurposeDefinition

    stored = Profile(profile_id="p1", name="Legacy", provider_id="pi", endpoint_id="dmxapi", model="second")
    catalog = load_model_catalog(_clerk(), role="user")
    resolved = _resolve(
        PurposeDefinition("chat"),
        "p1",
        {"p1": stored},
        catalog,
    )
    assert (resolved.endpoint_id, resolved.model, resolved.source) == ("builtin", "second", "saved")
    assert resolved.profile == stored


def test_responses_driver_selects_the_responses_protocol():
    from app.gateway.capabilities import Capability
    from app.gateway.endpoints import endpoint_from_config

    provider = pcs.EndpointRuntimeConfig(
        endpoint_id="codexProxy",
        display_name="Local codexProxy",
        driver="openai_responses",
        base_url="https://provider.example/v1",
        models_url="",
        api_key="k",
        default_model="gpt-5.5",
        model_ids=["gpt-5.5"],
        is_active=True,
    )
    endpoint = endpoint_from_config("clerk_regular", provider, "gpt-5.5", Capability.CHAT)

    assert endpoint.protocol == "openai_responses"


def _usage(clerk_user_id: str) -> list:
    with Session(engine) as session:
        return list(session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_user_id)).all())


def _clear_usage(clerk_user_id: str) -> None:
    with Session(engine) as session:
        for row in session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_user_id)).all():
            session.delete(row)
        session.commit()


def _probe_reply() -> dict:
    return {
        "choices": [{"message": {"content": "OK"}}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 10},
    }


def test_hosted_admin_model_probe_is_metered_as_a_connection_test(
    provider_admin, unified_authenticated_client, configured_platform_provider
):
    """A model probe is a real model call on the platform key, so the gateway meters it;
    the catalog-only probe answers from the configured platform row and records nothing."""
    _clear_usage(ADMIN_CLERK_ID)

    with (
        patch("app.gateway.catalog.protocols.list_models"),
        patch("app.gateway.core.protocols.openai_chat_complete", return_value=_probe_reply()) as complete,
    ):
        catalog = unified_authenticated_client.post("/api/config/endpoints/builtin/test", json=None)
        assert catalog.status_code == 200, catalog.text
        assert _usage(ADMIN_CLERK_ID) == []

        probed = unified_authenticated_client.post(
            "/api/config/endpoints/builtin/test", json={"model": "gpt-4o-mini"}
        )
        assert probed.status_code == 200, probed.text
        assert probed.json()["success"] is True

    complete.assert_called_once()
    assert [(event.purpose, event.plugin) for event in _usage(ADMIN_CLERK_ID)] == [("connection_test", "")]


def test_hosted_admin_model_probe_stops_at_a_failed_catalog(
    provider_admin, unified_authenticated_client, configured_platform_provider
):
    _clear_usage(ADMIN_CLERK_ID)

    with (
        patch("app.gateway.catalog.protocols.list_models", side_effect=RuntimeError("Catalog unreachable")),
        patch("app.gateway.core.protocols.openai_chat_complete") as complete,
    ):
        response = unified_authenticated_client.post(
            "/api/config/endpoints/builtin/test", json={"model": "gpt-4o-mini"}
        )

    assert response.status_code == 200, response.text
    assert response.json()["success"] is False
    assert "Catalog unreachable" in response.json()["message"]
    complete.assert_not_called()
    assert _usage(ADMIN_CLERK_ID) == []


def test_hosted_admin_model_probe_refuses_a_negative_balance_before_the_call(
    provider_admin, unified_authenticated_client, configured_platform_provider
):
    """With a negative balance the gateway refuses the probe before the model transport runs."""
    _clear_usage(ADMIN_CLERK_ID)
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == ADMIN_CLERK_ID)).first()
        original_balance = float(user.token_balance)
        user.token_balance = -1.0
        session.add(user)
        session.commit()

    try:
        with (
            patch("app.gateway.catalog.protocols.list_models"),
            patch("app.gateway.core.protocols.openai_chat_complete") as complete,
        ):
            response = unified_authenticated_client.post(
                "/api/config/endpoints/builtin/test", json={"model": "gpt-4o-mini"}
            )

        assert response.status_code == 200, response.text
        assert response.json()["success"] is False
        assert "Insufficient token balance" in response.json()["message"]
        complete.assert_not_called()
    finally:
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == ADMIN_CLERK_ID)).first()
            user.token_balance = original_balance
            session.add(user)
            session.commit()

    assert _usage(ADMIN_CLERK_ID) == []


def _ledger(clerk_user_id: str) -> list:
    with Session(engine) as session:
        return list(
            session.exec(
                select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id)
            ).all()
        )


def _clear_ledger(clerk_user_id: str) -> None:
    with Session(engine) as session:
        for row in session.exec(
            select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_user_id)
        ).all():
            session.delete(row)
        session.commit()


def test_local_edition_probes_stay_free(
    provider_admin, unified_authenticated_client, monkeypatch
):
    """The self-hosted edition brings its own keys: a model probe runs against the
    user's own provider and never touches the token ledger."""
    monkeypatch.setattr(settings, "APP_MODE", "local")
    clerk_user_id = settings.LOCAL_USER_CLERK_ID
    _clear_ledger(clerk_user_id)
    with Session(engine) as session:
        if session.get(AuthUser, clerk_user_id) is None:
            session.add(AuthUser(clerk_user_id=clerk_user_id, username="local_user", role="user", token_balance=0.0))
            session.commit()
    pcs.upsert_endpoint_config(
        clerk_user_id=clerk_user_id,
        endpoint_id="dmxapi",
        display_name="My provider",
        driver="openai_chat",
        base_url="https://own.example/v1",
        models_url="",
        api_key="own-key",
        default_model="gpt-4o-mini",
        model_ids=["gpt-4o-mini"],
        is_active=False,
    )

    try:
        with (
            patch("app.gateway.catalog.protocols.list_models"),
            patch("app.gateway.core.protocols.openai_chat_complete", return_value=_probe_reply()),
        ):
            response = unified_authenticated_client.post(
                "/api/config/endpoints/dmxapi/test", json={"model": "gpt-4o-mini"}
            )

        assert response.status_code == 200, response.text
        assert response.json()["success"] is True
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == clerk_user_id)
            ).all():
                session.delete(row)
            session.commit()

    assert _ledger(clerk_user_id) == []


def test_hosted_builtin_accepts_the_completions_driver_only(configured_platform_provider):
    """Every hosted consumer of the built-in provider speaks OpenAI-compatible
    completions, so the platform row pins that driver; the self-hosted edition
    keeps choosing among drivers."""
    with pytest.raises(ValueError, match="OpenAI-compatible"):
        _save(driver="openai_responses")
    with pytest.raises(ValueError, match="OpenAI-compatible"):
        _save(driver="openrouter")
    assert _save(driver="openai_chat").driver == "openai_chat"
