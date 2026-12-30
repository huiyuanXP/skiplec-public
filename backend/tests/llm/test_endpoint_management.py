"""Self-hosted endpoint management: list, save, enable, default transfer, delete, trash, order, keys."""

from __future__ import annotations

import logging
import socket
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, LLMProviderConfig
from app.llm import url_security
from app.llm.endpoint_config_service import (
    SYSTEM_ENDPOINT,
    DispatchSelectionError,
    EndpointNotFoundError,
    delete_endpoint_config,
    get_endpoint_config,
    list_endpoint_configs,
    resolve_endpoint_for_dispatch,
    set_active_endpoint,
)
from tests.conftest import create_user, store_endpoint

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

USER = settings.LOCAL_USER_CLERK_ID
PUBLIC_ADDRESS = "93.184.216.34"


@pytest.fixture(autouse=True)
def local_account_and_clean_rows(unified_authenticated_client):
    with Session(engine) as session:
        if session.get(AuthUser, USER) is None:
            session.add(
                AuthUser(
                    clerk_user_id=USER,
                    username="local_user",
                    role="user",
                    token_balance=0.0,
                )
            )
            session.commit()
        for row in session.exec(
            select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == USER)
        ).all():
            session.delete(row)
        session.commit()
    yield
    with Session(engine) as session:
        for row in session.exec(
            select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == USER)
        ).all():
            session.delete(row)
        session.commit()


@pytest.fixture
def hosted(monkeypatch):
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=False))


@pytest.fixture
def local(monkeypatch):
    monkeypatch.setattr(url_security, "settings", SimpleNamespace(is_local_mode=True))


def _resolves_to(address):
    return patch("socket.getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))])


def _body(provider_id="mine", **overrides):
    body = {
        "endpoint_id": provider_id,
        "display_name": provider_id.title(),
        "driver": "openai_chat",
        "base_url": "https://api.example.com/v1",
        "models_url": "",
        "api_key": "sk-secret-abcd1234",
        "default_model": "m1",
        "model_ids": ["m1"],
    }
    body.update(overrides)
    return body


def _save(client, provider_id="mine", **overrides):
    return client.post("/api/config/endpoints", json=_body(provider_id, **overrides))


def _by_id(client):
    return {item["endpoint_id"]: item for item in client.get("/api/config/endpoints").json()["endpoints"]}


def _listing(client):
    response = client.get("/api/config/endpoints")
    assert response.status_code == 200, response.text
    return response.json()


# -- fresh account and the system OpenRouter endpoint ----------------------------------------------


def test_fresh_account_sees_only_openrouter_even_with_every_old_environment_default(
    unified_authenticated_client, monkeypatch
):
    for name, value in {
        "DMXAPI_BASE_URL": "https://dmxapi.example/v1",
        "DMXAPI_API_KEY": "operator-dmx-key",
        "DMXAPI_DEFAULT_MODEL": "gpt-4o-mini",
        "NEWAPI_BASE_URL": "https://newapi.example/v1",
        "NEWAPI_API_KEY": "operator-newapi-key",
        "EXAMPLE_BASE_URL": "https://api.example.test/v1",
        "EXAMPLE_API_KEY": "operator-example-key",
        "OPENROUTER_BASE_URL": "https://openrouter.rotated/v1",
        "OPENROUTER_API_KEY": "operator-openrouter-key",
        "CODEX_PROXY_BASE_URL": "http://127.0.0.1:8080/v1",
        "CODEX2API_TOKEN": "operator-codex-token",
        "MODEL_PROVIDER_MAP": '{"gpt-6-luna":"newapi"}',
    }.items():
        monkeypatch.setenv(name, value)

    payload = _listing(unified_authenticated_client)

    assert payload["active_endpoint_id"] == "openrouter"
    assert [entry["endpoint_id"] for entry in payload["endpoints"]] == ["openrouter"]
    openrouter = payload["endpoints"][0]
    assert openrouter == {
        "endpoint_id": "openrouter",
        "display_name": "OpenRouter",
        "driver": "openai_chat",
        "base_url": "https://openrouter.ai/api/v1",
        "models_url": "",
        "default_model": "openrouter/auto",
        "model_ids": [],
        "max_output_tokens": None,
        "is_active": True,
        "is_system": True,
        "enabled": True,
        "api_key_configured": False,
        "api_key_hint": "",
    }


def test_openrouter_name_and_protocol_are_fixed_and_its_row_is_written_on_first_change(
    unified_authenticated_client, local
):
    saved = _save(
        unified_authenticated_client,
        "openrouter",
        display_name="Renamed",
        driver="openai_responses",
        base_url="https://proxy.example/v1",
        api_key="sk-" + "openrouter-key-123456",
        model_ids=["auto"],
    )

    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert (body["display_name"], body["driver"], body["is_system"]) == ("OpenRouter", "openai_chat", True)
    assert body["base_url"] == "https://proxy.example/v1"
    assert body["api_key_configured"] is True
    with Session(engine) as session:
        row = session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == USER,
                LLMProviderConfig.provider_id == "openrouter",
            )
        ).one()
        assert (row.display_name, row.driver, row.models_url) == (
            "OpenRouter",
            "openai_chat",
            SYSTEM_ENDPOINT.models_url,
        )


def test_every_role_sees_the_same_own_endpoint_list(unified_authenticated_client, local, monkeypatch):
    store_endpoint(USER, "mine", display_name="Mine", api_key="key")
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")
    as_user = _listing(unified_authenticated_client)

    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin")
    as_admin = _listing(unified_authenticated_client)

    assert as_user == as_admin
    assert {entry["endpoint_id"] for entry in as_user["endpoints"]} == {"mine", "openrouter"}


# -- validation, URL policy, masked key ------------------------------------------------------------


@pytest.mark.parametrize(
    ("base_url", "address", "message"),
    [
        ("http://api.example.com/v1", PUBLIC_ADDRESS, "public HTTPS"),
        ("https://internal.example.com/v1", "10.0.0.5", "public HTTPS address"),
        ("https://169.254.169.254/latest", "169.254.169.254", "public HTTPS address"),
        ("ftp://api.example.com/v1", PUBLIC_ADDRESS, "valid HTTP(S) URL"),
        ("https://user:pass@api.example.com/v1", PUBLIC_ADDRESS, "valid HTTP(S) URL"),
    ],
)
def test_non_local_save_rejects_unsafe_base_urls(unified_authenticated_client, hosted, base_url, address, message):
    with _resolves_to(address):
        response = _save(unified_authenticated_client, base_url=base_url)

    assert response.status_code == 400
    assert message in response.json()["detail"]
    assert "sk-secret-abcd1234" not in response.text
    assert "mine" not in _by_id(unified_authenticated_client)


def test_non_local_save_accepts_a_public_https_base_url(unified_authenticated_client, hosted):
    with _resolves_to(PUBLIC_ADDRESS):
        response = _save(unified_authenticated_client)

    assert response.status_code == 200


def test_save_requires_a_base_url(unified_authenticated_client, local):
    response = _save(unified_authenticated_client, base_url="  ")

    assert response.status_code == 400
    assert response.json() == {"detail": "Endpoint base URL is required"}


@pytest.mark.parametrize("driver", ["dmxapi", "openrouter", "responses", "other"])
def test_save_accepts_only_the_two_protocol_drivers(unified_authenticated_client, local, driver):
    response = _save(unified_authenticated_client, driver=driver)

    assert response.status_code == 400
    assert "Unsupported endpoint driver" in response.json()["detail"]


@pytest.mark.parametrize("driver", ["openai_chat", "openai_responses"])
def test_save_accepts_both_protocol_drivers(unified_authenticated_client, local, driver):
    response = _save(unified_authenticated_client, driver=driver)

    assert response.status_code == 200, response.text
    assert response.json()["driver"] == driver


def test_local_mode_saves_a_loopback_provider_such_as_ollama(unified_authenticated_client, local):
    response = _save(
        unified_authenticated_client,
        "ollama",
        base_url="http://localhost:11434/v1",
        api_key="ollama-key",
    )

    assert response.status_code == 200
    assert response.json()["base_url"] == "http://localhost:11434/v1"


def test_local_mode_still_rejects_credentials_in_the_url(unified_authenticated_client, local):
    response = _save(unified_authenticated_client, base_url="http://user:pass@localhost:11434/v1")

    assert response.status_code == 400


def test_local_mode_lists_models_from_a_loopback_catalog(local):
    from app.gateway import catalog as gateway_catalog

    provider = SimpleNamespace(
        endpoint_id="ollama",
        driver="openai_chat",
        base_url="http://localhost:11434/v1",
        models_url="http://localhost:11434/v1/models",
    )
    with patch(
        "socket.getaddrinfo",
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 11434))],
    ):
        assert gateway_catalog._resolve_models_endpoint(provider) == "127.0.0.1"


def test_non_local_mode_keeps_loopback_catalogs_unreachable(hosted, monkeypatch):
    from app.gateway import catalog as gateway_catalog

    monkeypatch.setattr("app.gateway.catalog.settings", SimpleNamespace(is_local_mode=False))
    provider = SimpleNamespace(
        endpoint_id="ollama",
        driver="openai_chat",
        base_url="http://localhost:11434/v1",
        models_url="http://localhost:11434/v1/models",
    )
    with patch(
        "socket.getaddrinfo",
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 11434))],
    ):
        assert gateway_catalog._resolve_models_endpoint(provider) is None


def test_models_url_is_validated_and_never_echoes_the_key(unified_authenticated_client, local):
    unsafe = _save(
        unified_authenticated_client,
        "unsafe",
        models_url="file:///etc/passwd",
        api_key="must-not-be-echoed",
    )
    cross = _save(
        unified_authenticated_client,
        "cross",
        base_url="https://api.example.com/v1",
        models_url="https://catalog.example.net/models",
        api_key="must-not-be-forwarded",
    )

    assert unsafe.status_code == 400
    assert unsafe.json() == {"detail": "Models endpoint must use http:// or https://"}
    assert "must-not-be-echoed" not in unsafe.text
    assert cross.status_code == 400
    assert cross.json() == {"detail": "Models endpoint must use the endpoint base URL origin"}
    assert "must-not-be-forwarded" not in cross.text


def test_local_save_rejects_platform_max_output_tokens(unified_authenticated_client, local):
    response = _save(unified_authenticated_client, max_output_tokens=100)

    assert response.status_code == 400
    assert "hosted built-in endpoint" in response.json()["detail"]


def test_stored_key_is_reported_as_its_last_four_characters_only(unified_authenticated_client, local):
    saved = _save(unified_authenticated_client).json()

    assert saved["api_key_configured"] is True
    assert saved["api_key_hint"] == "1234"
    assert "api_key" not in saved
    listed = _by_id(unified_authenticated_client)["mine"]
    assert listed["api_key_hint"] == "1234"
    assert "sk-secret" not in str(_listing(unified_authenticated_client))


def test_short_keys_expose_no_hint(unified_authenticated_client, local):
    short = _save(unified_authenticated_client, "short", api_key="abc123").json()

    assert short["api_key_configured"] is True
    assert short["api_key_hint"] == ""


def test_save_and_list_never_log_the_api_key(unified_authenticated_client, local, caplog):
    secret = "sk-" + "super-secret-value-987654"
    with caplog.at_level(logging.DEBUG):
        response = _save(unified_authenticated_client, api_key=secret)
        listing = unified_authenticated_client.get("/api/config/endpoints")

    assert response.status_code == 200
    assert secret not in response.text
    assert secret not in listing.text
    assert secret not in caplog.text


def test_key_stays_bound_to_its_origin_path_changes_keep_it_and_origin_changes_need_a_decision(
    unified_authenticated_client, local
):
    saved = _save(unified_authenticated_client, base_url="https://api.example.com/v1", api_key="sk-key-123456")
    assert saved.status_code == 200

    same_origin_new_path = _save(
        unified_authenticated_client,
        base_url="https://api.example.com/v2/chat",
        api_key=None,
        model_ids=["m2"],
    )
    assert same_origin_new_path.status_code == 200, same_origin_new_path.text
    assert same_origin_new_path.json()["api_key_configured"] is True
    assert same_origin_new_path.json()["api_key_hint"] == "3456"

    moved = _save(
        unified_authenticated_client,
        base_url="https://other.example.com/v1",
        api_key=None,
    )
    assert moved.status_code == 400
    assert moved.json() == {
        "detail": "Keeping the stored API key requires the same base URL origin; re-enter or clear the key"
    }

    reentered = _save(
        unified_authenticated_client,
        base_url="https://other.example.com/v1",
        api_key="sk-new-key-654321",
    )
    assert reentered.status_code == 200
    assert reentered.json()["api_key_hint"] == "4321"

    cleared = _save(
        unified_authenticated_client,
        base_url="https://third.example.com/v1",
        api_key="",
    )
    assert cleared.status_code == 200
    assert cleared.json()["api_key_configured"] is False
    assert cleared.json()["api_key_hint"] == ""


# -- enable/disable and default transfer ------------------------------------------------------------


def test_a_provider_can_be_disabled_and_enabled_again(unified_authenticated_client, local):
    _save(unified_authenticated_client)

    disabled = unified_authenticated_client.post("/api/config/endpoints/mine/enabled", json={"enabled": False})
    assert disabled.status_code == 200
    assert disabled.json()["enabled"] is False
    assert _by_id(unified_authenticated_client)["mine"]["enabled"] is False

    enabled = unified_authenticated_client.post("/api/config/endpoints/mine/enabled", json={"enabled": True})
    assert enabled.status_code == 200
    assert enabled.json()["enabled"] is True


def test_saving_a_disabled_provider_keeps_it_disabled(unified_authenticated_client, local):
    _save(unified_authenticated_client)
    unified_authenticated_client.post("/api/config/endpoints/mine/enabled", json={"enabled": False})

    resaved = _save(unified_authenticated_client, display_name="Renamed").json()

    assert resaved["display_name"] == "Renamed"
    assert resaved["enabled"] is False


def test_the_default_provider_cannot_be_disabled_without_a_successor(unified_authenticated_client, local):
    response = unified_authenticated_client.post(
        "/api/config/endpoints/openrouter/enabled", json={"enabled": False}
    )

    assert response.status_code == 409
    assert "default" in response.json()["detail"]
    assert _by_id(unified_authenticated_client)["openrouter"]["enabled"] is True


def test_a_stored_openrouter_row_without_the_default_flag_still_needs_a_successor(
    unified_authenticated_client, local, store_endpoint
):
    """The upgrade stores OpenRouter with no default flag when the account had no other usable endpoint."""
    store_endpoint(USER, "openrouter", display_name="OpenRouter", is_active=False)
    assert _listing(unified_authenticated_client)["active_endpoint_id"] == "openrouter"

    response = unified_authenticated_client.post(
        "/api/config/endpoints/openrouter/enabled", json={"enabled": False}
    )

    assert response.status_code == 409
    assert _by_id(unified_authenticated_client)["openrouter"]["enabled"] is True


def test_disabling_the_default_transfers_it_to_the_successor_and_enables_the_successor(
    unified_authenticated_client, local
):
    _save(unified_authenticated_client, "next")
    unified_authenticated_client.post("/api/config/endpoints/next/enabled", json={"enabled": False})
    assert _listing(unified_authenticated_client)["active_endpoint_id"] == "openrouter"

    response = unified_authenticated_client.post(
        "/api/config/endpoints/openrouter/enabled",
        json={"enabled": False, "successor": "next"},
    )

    assert response.status_code == 200, response.text
    payload = _listing(unified_authenticated_client)
    assert payload["active_endpoint_id"] == "next"
    by_id = {entry["endpoint_id"]: entry for entry in payload["endpoints"]}
    assert (by_id["openrouter"]["enabled"], by_id["openrouter"]["is_active"]) == (False, False)
    assert (by_id["next"]["enabled"], by_id["next"]["is_active"]) == (True, True)


def test_disabling_a_default_provider_with_successor_same_as_self_or_missing_is_rejected(
    unified_authenticated_client, local
):
    same = unified_authenticated_client.post(
        "/api/config/endpoints/openrouter/enabled",
        json={"enabled": False, "successor": "openrouter"},
    )
    missing = unified_authenticated_client.post(
        "/api/config/endpoints/openrouter/enabled",
        json={"enabled": False, "successor": "not-there"},
    )

    assert same.status_code == 400
    assert missing.status_code == 404
    assert _by_id(unified_authenticated_client)["openrouter"]["enabled"] is True


def test_a_disabled_provider_cannot_become_the_default(unified_authenticated_client, local):
    _save(unified_authenticated_client)
    unified_authenticated_client.post("/api/config/endpoints/mine/enabled", json={"enabled": False})

    activate = unified_authenticated_client.post("/api/config/endpoints/mine/activate")
    save_active = _save(unified_authenticated_client, is_active=True)

    assert activate.status_code == 409
    assert save_active.status_code == 409
    assert _listing(unified_authenticated_client)["active_endpoint_id"] == "openrouter"


def test_enabled_flag_rejects_unknown_and_other_users_providers(unified_authenticated_client, local):
    other = create_user("provider_other_user")
    with Session(engine) as session:
        session.add(
            LLMProviderConfig(
                clerk_user_id=other,
                provider_id="theirs",
                display_name="Theirs",
                driver="openai_chat",
                base_url="https://api.example.com/v1",
                api_key="their-key-0000",
            )
        )
        session.commit()
    try:
        unknown = unified_authenticated_client.post("/api/config/endpoints/nope/enabled", json={"enabled": False})
        theirs = unified_authenticated_client.post("/api/config/endpoints/theirs/enabled", json={"enabled": False})

        assert unknown.status_code == 404
        assert theirs.status_code == 404
        with Session(engine) as session:
            row = session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.provider_id == "theirs")
            ).one()
            assert row.enabled is True
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == other)
            ).all():
                session.delete(row)
            session.commit()
            user = session.get(AuthUser, other)
            if user is not None:
                session.delete(user)
                session.commit()


def test_enabled_flag_requires_a_boolean_body(unified_authenticated_client):
    response = unified_authenticated_client.post("/api/config/endpoints/openrouter/enabled", json={})

    assert response.status_code == 422


def test_a_disabled_default_openrouter_blocks_reads_and_dispatch(store_endpoint):
    store_endpoint(USER, "openrouter", display_name="OpenRouter", is_active=True, enabled=False)

    with pytest.raises(EndpointNotFoundError) as exc_info:
        get_endpoint_config(USER, None)
    assert exc_info.value.code == "endpoint_disabled"

    with pytest.raises(DispatchSelectionError) as exc_info:
        resolve_endpoint_for_dispatch(USER, "", "m")
    assert (exc_info.value.code, exc_info.value.endpoint_id) == ("endpoint_disabled", "openrouter")


def test_saving_a_disabled_default_openrouter_keeps_it_disabled_until_enabled(
    unified_authenticated_client, local, store_endpoint
):
    store_endpoint(USER, "openrouter", display_name="OpenRouter", is_active=True, enabled=False)

    saved = _save(
        unified_authenticated_client,
        "openrouter",
        api_key="sk-new-key-123456",
        model_ids=["m1"],
    )

    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert (body["enabled"], body["is_active"]) == (False, True)
    assert (body["api_key_configured"], body["api_key_hint"], body["model_ids"]) == (True, "3456", ["m1"])
    with pytest.raises(EndpointNotFoundError) as exc_info:
        get_endpoint_config(USER, None)
    assert exc_info.value.code == "endpoint_disabled"

    enabled = unified_authenticated_client.post("/api/config/endpoints/openrouter/enabled", json={"enabled": True})
    assert enabled.status_code == 200, enabled.text
    assert get_endpoint_config(USER, None).endpoint_id == "openrouter"
    assert resolve_endpoint_for_dispatch(USER, "", "m1") == "openrouter"


# -- delete, successor, soft delete, duplicate -----------------------------------------------------


def test_deleting_the_default_provider_requires_a_successor(unified_authenticated_client, local):
    _save(unified_authenticated_client, "mine", is_active=True)

    refused = unified_authenticated_client.delete("/api/config/endpoints/mine")

    assert refused.status_code == 409
    assert "another default" in refused.json()["detail"]
    assert "mine" in _by_id(unified_authenticated_client)

    deleted = unified_authenticated_client.delete(
        "/api/config/endpoints/mine", params={"successor": "openrouter"}
    )
    assert deleted.status_code == 200
    assert deleted.json() == {"deleted": "mine", "active_endpoint_id": "openrouter"}
    assert "mine" not in _by_id(unified_authenticated_client)


def test_deleting_a_default_transfers_it_to_a_disabled_successor_and_enables_it(
    unified_authenticated_client, local
):
    _save(unified_authenticated_client, "next")
    unified_authenticated_client.post("/api/config/endpoints/next/enabled", json={"enabled": False})
    _save(unified_authenticated_client, "mine", is_active=True)

    deleted = unified_authenticated_client.delete(
        "/api/config/endpoints/mine", params={"successor": "next"}
    )

    assert deleted.status_code == 200, deleted.text
    assert deleted.json() == {"deleted": "mine", "active_endpoint_id": "next"}
    payload = _listing(unified_authenticated_client)
    assert payload["active_endpoint_id"] == "next"
    by_id = {entry["endpoint_id"]: entry for entry in payload["endpoints"]}
    assert by_id["next"]["enabled"] is True and by_id["next"]["is_active"] is True


def test_delete_rejects_openrouter_unknown_and_bad_successors(unified_authenticated_client, local):
    _save(unified_authenticated_client, "mine", is_active=True)

    assert unified_authenticated_client.delete("/api/config/endpoints/openrouter").status_code == 400
    assert unified_authenticated_client.delete("/api/config/endpoints/not_there").status_code == 404
    assert (
        unified_authenticated_client.delete(
            "/api/config/endpoints/mine", params={"successor": "mine"}
        ).status_code
        == 400
    )
    assert (
        unified_authenticated_client.delete(
            "/api/config/endpoints/mine", params={"successor": "not_there"}
        ).status_code
        == 404
    )


def test_deleting_a_non_default_keeps_the_default_and_repeat_delete_is_idempotent(
    unified_authenticated_client, local
):
    _save(unified_authenticated_client, "mine")

    first = unified_authenticated_client.delete("/api/config/endpoints/mine")
    second = unified_authenticated_client.delete("/api/config/endpoints/mine")

    assert first.status_code == 200
    assert first.json() == {"deleted": "mine", "active_endpoint_id": "openrouter"}
    assert second.status_code == 200
    assert second.json() == {"deleted": "mine", "active_endpoint_id": "openrouter"}
    assert "mine" not in _by_id(unified_authenticated_client)


def test_creating_an_endpoint_whose_id_is_in_the_trash_conflicts(unified_authenticated_client, local):
    _save(unified_authenticated_client, "mine")
    assert unified_authenticated_client.delete("/api/config/endpoints/mine").status_code == 200

    response = _save(unified_authenticated_client, "mine", display_name="Again")

    assert response.status_code == 409
    assert response.json() == {
        "detail": "This endpoint is in the Trash. Restore it or use another ID."
    }


def test_deleted_endpoint_keeps_its_key_hint_in_the_trash_and_purge_removes_the_row_and_key(
    unified_authenticated_client, local
):
    _save(unified_authenticated_client, "mine", api_key="sk-secret-abcd1234")
    assert unified_authenticated_client.delete("/api/config/endpoints/mine").status_code == 200

    trash = unified_authenticated_client.get("/api/html_notes/trash/")
    assert trash.status_code == 200, trash.text
    assert "sk-secret" not in trash.text
    entries = [entry for entry in trash.json() if entry["kind"] == "endpoint"]
    assert [(entry["id"], entry["name"]) for entry in entries] == [("mine", "Mine")]

    purged = unified_authenticated_client.delete("/api/html_notes/trash/endpoint/mine")
    assert purged.status_code == 200, purged.text
    with Session(engine) as session:
        assert session.exec(
            select(LLMProviderConfig).where(
                LLMProviderConfig.clerk_user_id == USER,
                LLMProviderConfig.provider_id == "mine",
            )
        ).first() is None


def test_restoring_an_endpoint_keeps_its_enabled_state_and_never_becomes_default(
    unified_authenticated_client, local
):
    _save(unified_authenticated_client, "enabled_one")
    assert unified_authenticated_client.delete("/api/config/endpoints/enabled_one").status_code == 200
    restored = unified_authenticated_client.post(
        "/api/html_notes/trash/endpoint/enabled_one/restore"
    )
    assert restored.status_code == 200, restored.text
    entry = _by_id(unified_authenticated_client)["enabled_one"]
    assert (entry["enabled"], entry["is_active"]) == (True, False)
    assert _listing(unified_authenticated_client)["active_endpoint_id"] == "openrouter"

    _save(unified_authenticated_client, "disabled_one")
    assert (
        unified_authenticated_client.post(
            "/api/config/endpoints/disabled_one/enabled", json={"enabled": False}
        ).status_code
        == 200
    )
    assert unified_authenticated_client.delete("/api/config/endpoints/disabled_one").status_code == 200
    restored_disabled = unified_authenticated_client.post(
        "/api/html_notes/trash/endpoint/disabled_one/restore"
    )
    assert restored_disabled.status_code == 200, restored_disabled.text
    entry = _by_id(unified_authenticated_client)["disabled_one"]
    assert (entry["enabled"], entry["is_active"]) == (False, False)
    assert _listing(unified_authenticated_client)["active_endpoint_id"] == "openrouter"


# -- reorder ---------------------------------------------------------------------------------------


def test_reorder_persists_the_given_order_and_keeps_the_rest_after_it(unified_authenticated_client, local):
    _save(unified_authenticated_client, "alpha")
    _save(unified_authenticated_client, "beta")

    response = unified_authenticated_client.put(
        "/api/config/endpoints/order", json={"endpoint_ids": ["beta", "openrouter"]}
    )

    assert response.status_code == 200
    ids = [item["endpoint_id"] for item in response.json()["endpoints"]]
    assert ids[:2] == ["beta", "openrouter"]
    assert set(ids) == {"alpha", "beta", "openrouter"}
    listed = [item["endpoint_id"] for item in _listing(unified_authenticated_client)["endpoints"]]
    assert listed == ids


def test_reordering_openrouter_first_writes_its_full_constant_row(unified_authenticated_client, local):
    response = unified_authenticated_client.put(
        "/api/config/endpoints/order", json={"endpoint_ids": ["openrouter"]}
    )

    assert response.status_code == 200
    openrouter = _by_id(unified_authenticated_client)["openrouter"]
    assert openrouter["base_url"] == "https://openrouter.ai/api/v1"
    assert openrouter["display_name"] == "OpenRouter"
    assert openrouter["driver"] == "openai_chat"
    assert openrouter["default_model"] == "openrouter/auto"


@pytest.mark.parametrize(
    ("endpoint_ids", "status"),
    [(["openrouter", "openrouter"], 400), (["openrouter", "not_there"], 404)],
)
def test_reorder_rejects_duplicates_and_unknown_ids(unified_authenticated_client, endpoint_ids, status):
    response = unified_authenticated_client.put("/api/config/endpoints/order", json={"endpoint_ids": endpoint_ids})

    assert response.status_code == status


def test_connection_test_reports_latency(unified_authenticated_client, local):
    _save(unified_authenticated_client)

    with patch("app.gateway.catalog.protocols.list_models") as list_models:
        list_models.return_value = [{"id": "m1", "name": "m1"}]
        response = unified_authenticated_client.post("/api/config/endpoints/mine/test")

    assert response.status_code == 200
    body = response.json()
    assert body["success"] is True
    assert isinstance(body["latency_ms"], int) and body["latency_ms"] >= 0
    assert body["model"] is None
    list_models.assert_called_once()


def test_reorder_rejects_unknown_ids(unified_authenticated_client):
    response = unified_authenticated_client.put(
        "/api/config/endpoints/order", json={"endpoint_ids": ["openrouter", "not_there"]}
    )

    assert response.status_code == 404


# -- connection test -------------------------------------------------------------------------------


def test_connection_test_probes_a_selected_model(unified_authenticated_client, local):
    _save(unified_authenticated_client, model_ids=["m1", "m2"])
    prepared = MagicMock()
    prepared.complete.return_value = {"call_id": "call_probe", "choices": [{"message": {"content": "OK"}}]}

    with (
        patch("app.gateway.catalog.protocols.list_models", return_value=[{"id": "m1", "name": "m1"}]),
        patch("app.gateway.catalog.prepare_chat_from_config", return_value=prepared) as resolve,
    ):
        response = unified_authenticated_client.post("/api/config/endpoints/mine/test", json={"model": "m2"})

    body = response.json()
    assert body["success"] is True
    assert body["model"] == "m2"
    assert resolve.call_args.args[2] == "m2"
    assert prepared.complete.call_args.kwargs["max_tokens"] == 16


def test_connection_test_reports_a_failing_model_probe(unified_authenticated_client, local):
    _save(unified_authenticated_client)
    prepared = MagicMock()
    prepared.complete.side_effect = RuntimeError("model not found")

    with (
        patch("app.gateway.catalog.protocols.list_models", return_value=[{"id": "m1", "name": "m1"}]),
        patch("app.gateway.catalog.prepare_chat_from_config", return_value=prepared),
    ):
        response = unified_authenticated_client.post("/api/config/endpoints/mine/test", json={"model": "m1"})

    body = response.json()
    assert response.status_code == 200
    assert body["success"] is False
    assert "model not found" in body["message"]
    assert body["model"] == "m1"


def test_connection_test_skips_the_model_probe_when_the_catalog_check_fails(unified_authenticated_client, local):
    _save(unified_authenticated_client)

    with (
        patch("app.gateway.catalog.protocols.list_models", side_effect=RuntimeError("401 Unauthorized")),
        patch("app.gateway.catalog.prepare_chat_from_config") as resolve,
    ):
        response = unified_authenticated_client.post("/api/config/endpoints/mine/test", json={"model": "m1"})

    assert response.json()["success"] is False
    assert response.json()["message"] == "401 Unauthorized"
    resolve.assert_not_called()


def test_connection_test_refuses_a_model_that_is_not_selected(unified_authenticated_client, local):
    _save(unified_authenticated_client)

    with (
        patch("app.gateway.catalog.protocols.list_models") as list_models,
        patch("app.gateway.catalog.prepare_chat_from_config") as resolve,
    ):
        response = unified_authenticated_client.post(
            "/api/config/endpoints/mine/test", json={"model": "expensive-model"}
        )

    assert response.status_code == 400
    list_models.assert_not_called()
    resolve.assert_not_called()


def test_model_probe_on_openrouter_only_requires_the_model_to_be_selected(
    unified_authenticated_client, local
):
    _save(
        unified_authenticated_client,
        "openrouter",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-" + "openrouter-key-123456",
        model_ids=["m1"],
    )
    prepared = MagicMock()
    prepared.complete.return_value = {"call_id": "call_probe", "choices": [{"message": {"content": "OK"}}]}

    with (
        patch("app.gateway.catalog.protocols.list_models"),
        patch("app.gateway.catalog.prepare_chat_from_config", return_value=prepared),
    ):
        response = unified_authenticated_client.post(
            "/api/config/endpoints/openrouter/test", json={"model": "m1"}
        )

    assert response.status_code == 200, response.text
    assert response.json()["success"] is True


def test_connection_test_of_an_unknown_provider_is_404(unified_authenticated_client):
    assert unified_authenticated_client.post("/api/config/endpoints/nope/test").status_code == 404
    assert unified_authenticated_client.post("/api/config/endpoints/nope/test", json={"model": "m"}).status_code == 404


# -- isolation ---------------------------------------------------------------------------------


def test_two_accounts_have_separate_lists_and_cannot_touch_each_others_endpoints():
    first = create_user("endpoint_owner_one")
    second = create_user("endpoint_owner_two")
    try:
        store_endpoint(first, "mine", display_name="Mine", api_key="first-secret")
        store_endpoint(second, "theirs", display_name="Theirs", api_key="second-secret")

        first_ids = {endpoint.endpoint_id for endpoint in list_endpoint_configs(first)}
        second_ids = {endpoint.endpoint_id for endpoint in list_endpoint_configs(second)}
        assert first_ids == {"mine", "openrouter"}
        assert second_ids == {"theirs", "openrouter"}

        with pytest.raises(EndpointNotFoundError):
            delete_endpoint_config(first, "theirs")
        with pytest.raises(EndpointNotFoundError):
            set_active_endpoint(first, "theirs")
    finally:
        with Session(engine) as session:
            for clerk_user_id in (first, second):
                for row in session.exec(
                    select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == clerk_user_id)
                ).all():
                    session.delete(row)
                user = session.get(AuthUser, clerk_user_id)
                if user is not None:
                    session.delete(user)
            session.commit()


def test_concurrent_delete_and_set_default_leave_exactly_one_enabled_default():
    user = create_user("endpoint_concurrent")
    try:
        store_endpoint(user, "alpha", api_key="a", is_active=True)
        store_endpoint(user, "beta", api_key="b")
        store_endpoint(user, "gamma", api_key="c")

        with ThreadPoolExecutor(max_workers=2) as pool:
            delete_future = pool.submit(delete_endpoint_config, user, "alpha", "beta")
            default_future = pool.submit(set_active_endpoint, user, "gamma")
            delete_future.result()
            default_future.result()

        endpoints = list_endpoint_configs(user)
        active = [endpoint for endpoint in endpoints if endpoint.is_active]
        assert len(active) == 1
        assert active[0].enabled is True
        with Session(engine) as session:
            rows = session.exec(
                select(LLMProviderConfig).where(
                    LLMProviderConfig.clerk_user_id == user,
                    LLMProviderConfig.deleted_at.is_(None),
                )
            ).all()
        active_rows = [row for row in rows if row.is_active]
        assert len(active_rows) == 1
        assert active_rows[0].enabled is True
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == user)
            ).all():
                session.delete(row)
            user_row = session.get(AuthUser, user)
            if user_row is not None:
                session.delete(user_row)
            session.commit()


def test_concurrent_deletes_of_two_endpoints_leave_one_enabled_default():
    user = create_user("endpoint_concurrent_deletes")
    try:
        store_endpoint(user, "alpha", api_key="a", is_active=True)
        store_endpoint(user, "beta", api_key="b")
        store_endpoint(user, "gamma", api_key="c")

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(delete_endpoint_config, user, "alpha", "gamma")
            second = pool.submit(delete_endpoint_config, user, "beta", "gamma")
            first.result()
            second.result()

        endpoints = list_endpoint_configs(user)
        active = [endpoint for endpoint in endpoints if endpoint.is_active]
        assert len(active) == 1
        assert active[0].endpoint_id == "gamma"
        assert active[0].enabled is True
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.clerk_user_id == user)
            ).all():
                session.delete(row)
            user_row = session.get(AuthUser, user)
            if user_row is not None:
                session.delete(user_row)
            session.commit()
