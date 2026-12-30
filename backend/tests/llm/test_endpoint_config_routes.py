"""Endpoint routes, model catalogs, available-models composition and gateway protocol wiring."""

from __future__ import annotations

import json
import socket
from unittest.mock import MagicMock, patch

import httpx
import pytest
from sqlmodel import Session, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, LLMProviderConfig
from app.gateway import catalog as gateway_catalog
from app.gateway.billing import CallAttribution
from app.gateway.errors import GatewayRequestError
from app.llm import config_routes, endpoint_config_service
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.llm.gpt_handler import GPTHandler

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

USER = settings.LOCAL_USER_CLERK_ID


@pytest.fixture(autouse=True)
def clean_local_endpoints(unified_authenticated_client):
    with Session(engine) as session:
        if session.get(AuthUser, USER) is None:
            session.add(AuthUser(clerk_user_id=USER, username="local_user", role="user", token_balance=0.0))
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


def _save_endpoint(client, endpoint_id="mine", **overrides):
    body = {
        "endpoint_id": endpoint_id,
        "display_name": endpoint_id.title(),
        "driver": "openai_chat",
        "base_url": "https://api.example.com/v1",
        "models_url": "",
        "api_key": "sk-secret-abcd1234",
        "default_model": "m1",
        "model_ids": ["m1"],
    }
    body.update(overrides)
    response = client.post("/api/config/endpoints", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def test_hosted_provider_list_serves_only_the_platform_row(monkeypatch, unified_authenticated_client):
    """Stale self-configured rows from earlier self-managed usage leave the hosted list."""
    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")
    with Session(engine) as session:
        session.add(
            LLMProviderConfig(
                clerk_user_id="clerk_testuser",
                provider_id="dmxapi",
                display_name="Stale DMXAPI",
                driver="openai_chat",
                base_url="https://stale.example/v1",
            )
        )
        session.commit()
    try:
        response = unified_authenticated_client.get("/api/config/endpoints")
        payload = response.json()
        assert [provider["endpoint_id"] for provider in payload["endpoints"]] == ["builtin"]
        assert payload["endpoints"][0]["display_name"] == "内置"
        assert payload["endpoints"][0]["base_url"] == ""
        assert payload["endpoints"][0]["api_key_configured"] is False
    finally:
        with Session(engine) as session:
            for row in session.exec(
                select(LLMProviderConfig).where(LLMProviderConfig.provider_id == "dmxapi")
            ).all():
                session.delete(row)
            session.commit()


def test_hosted_regular_user_cannot_override_the_platform_provider(monkeypatch, unified_authenticated_client):
    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")

    save_response = unified_authenticated_client.post(
        "/api/config/endpoints",
        json={
            "endpoint_id": "builtin",
            "display_name": "内置",
            "driver": "openai_chat",
            "base_url": "https://attacker.example/v1",
            "models_url": "",
            "default_model": "attacker-model",
            "model_ids": ["attacker-model"],
            "is_active": True,
        },
    )
    models_response = unified_authenticated_client.get("/api/config/endpoints/openrouter/models")

    assert save_response.status_code == 403
    assert models_response.status_code == 404


@pytest.fixture
def local_regular_user(monkeypatch):
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "user")


def test_provider_models_are_served_by_gpt_handler(unified_authenticated_client):
    _save_endpoint(unified_authenticated_client, "codexProxy", driver="openai_responses")
    with patch(
        "app.llm.gpt_handler.gpt_handler.list_models",
        return_value=[{"id": "gpt-5.5", "name": "gpt-5.5"}],
    ) as mock_list:
        response = unified_authenticated_client.get("/api/config/endpoints/codexProxy/models")

    assert response.status_code == 200
    assert response.json()["models"] == [{"id": "gpt-5.5", "name": "gpt-5.5"}]
    mock_list.assert_called_once()


def test_available_models_combine_the_default_catalog_with_enabled_keyed_endpoints(
    monkeypatch, unified_authenticated_client
):
    _save_endpoint(unified_authenticated_client, "main", is_active=True, model_ids=["stored"])
    _save_endpoint(
        unified_authenticated_client,
        "extra",
        api_key="extra-key",
        model_ids=["shared", "extra-model"],
    )
    _save_endpoint(
        unified_authenticated_client,
        "disabled",
        api_key="disabled-key",
        model_ids=["disabled-model"],
    )
    unified_authenticated_client.post("/api/config/endpoints/disabled/enabled", json={"enabled": False})
    _save_endpoint(
        unified_authenticated_client,
        "nokey",
        api_key="",
        model_ids=["nokey-model"],
    )

    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin")
    monkeypatch.setattr(
        config_routes,
        "USER_NOTE_GENERATION_MODELS",
        [
            {"id": "shared", "name": "Configured Shared"},
            {"id": "extra-model", "name": "Configured Extra"},
            {"id": "not-selectable", "name": "Not Selectable"},
        ],
    )
    monkeypatch.setattr(config_routes, "USER_SLIDE_PARSING_MODELS", [{"id": "live-a", "name": "Slide A"}])
    monkeypatch.setattr(
        config_routes,
        "USER_LECTURE_PARSING_MODELS",
        [{"id": "extra-model", "name": "Lecture Extra"}],
    )

    with patch(
        "app.llm.gpt_handler.gpt_handler.list_models",
        return_value=[{"id": "live-a", "name": "Live A"}, {"id": "shared", "name": "Live Shared"}],
    ):
        response = unified_authenticated_client.get("/api/config/available-models")

    assert response.status_code == 200
    payload = response.json()
    assert payload["active_endpoint_id"] == "main"
    assert [m["id"] for m in payload["endpoint_models"]] == ["live-a", "shared", "extra-model"]
    assert payload["note_generation"] == [
        {"id": "shared", "name": "Configured Shared"},
        {"id": "extra-model", "name": "Configured Extra"},
        {"id": "live-a", "name": "Live A"},
    ]
    assert payload["slide_parsing"][0] == {"id": "live-a", "name": "Slide A"}
    assert [m["id"] for m in payload["parsing"]] == ["live-a", "extra-model", "shared"]


def test_available_models_list_enabled_keyed_endpoints_when_the_default_is_disabled(
    monkeypatch, unified_authenticated_client, store_endpoint
):
    store_endpoint(
        USER,
        "openrouter",
        is_active=True,
        enabled=False,
        api_key="fake-openrouter-key",
        model_ids=["off-model"],
    )
    _save_endpoint(
        unified_authenticated_client,
        "other",
        api_key="fake-other-key",
        model_ids=["vision"],
    )
    monkeypatch.setattr(
        config_routes,
        "USER_SLIDE_PARSING_MODELS",
        [{"id": "vision", "name": "Vision"}],
    )
    monkeypatch.setattr(
        config_routes,
        "USER_LECTURE_PARSING_MODELS",
        [{"id": "vision", "name": "Vision"}],
    )

    response = unified_authenticated_client.get("/api/config/available-models")

    assert response.status_code == 200
    payload = response.json()
    assert payload["active_endpoint_id"] == "openrouter"
    assert payload["endpoint_models"] == [{"id": "vision", "name": "vision"}]
    assert payload["slide_parsing"] == [{"id": "vision", "name": "Vision"}]
    assert payload["lecture_parsing"] == [{"id": "vision", "name": "Vision"}]


def test_available_models_are_empty_when_only_the_disabled_default_exists(
    monkeypatch, unified_authenticated_client, store_endpoint
):
    store_endpoint(
        USER,
        "openrouter",
        is_active=True,
        enabled=False,
        api_key="fake-openrouter-key",
        model_ids=["off-model"],
    )
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin")
    monkeypatch.setattr(
        config_routes,
        "USER_NOTE_GENERATION_MODELS",
        [{"id": "off-model", "name": "Off Model"}],
    )

    response = unified_authenticated_client.get("/api/config/available-models")

    assert response.status_code == 200
    payload = response.json()
    assert payload["active_endpoint_id"] == "openrouter"
    assert payload["endpoint_models"] == []
    assert payload["note_generation"] == []
    assert payload["parsing"] == []
    assert payload["slide_parsing"] == []
    assert payload["lecture_parsing"] == []


def test_available_models_regular_users_only_see_configured_purpose_models(
    monkeypatch, unified_authenticated_client, local_regular_user
):
    _save_endpoint(unified_authenticated_client, "main", is_active=True)
    monkeypatch.setattr(
        config_routes,
        "USER_NOTE_GENERATION_MODELS",
        [{"id": "configured-model", "name": "Configured Model"}],
    )
    monkeypatch.setattr(
        config_routes,
        "USER_SLIDE_PARSING_MODELS",
        [{"id": "parse-model", "name": "Allowed Parse Model"}],
    )
    monkeypatch.setattr(config_routes, "USER_LECTURE_PARSING_MODELS", [])

    with patch(
        "app.llm.gpt_handler.gpt_handler.list_models",
        return_value=[
            {"id": "configured-model", "name": "Live Configured"},
            {"id": "parse-model", "name": "Live Parse"},
            {"id": "unsupported-model", "name": "Live Unsupported"},
            {"id": "extra-live", "name": "Extra Live"},
        ],
    ):
        response = unified_authenticated_client.get("/api/config/available-models")

    assert response.status_code == 200
    payload = response.json()
    assert [m["id"] for m in payload["endpoint_models"]] == [
        "configured-model",
        "parse-model",
        "unsupported-model",
        "extra-live",
    ]
    assert payload["note_generation"] == [{"id": "configured-model", "name": "Configured Model"}]
    assert payload["slide_parsing"] == [{"id": "parse-model", "name": "Allowed Parse Model"}]
    assert payload["lecture_parsing"] == []
    assert payload["parsing"] == [{"id": "parse-model", "name": "Allowed Parse Model"}]


def test_available_models_are_empty_when_there_are_no_selectable_models(
    monkeypatch, unified_authenticated_client
):
    monkeypatch.setattr(settings, "LOCAL_USER_ROLE", "admin")
    monkeypatch.setattr(
        config_routes,
        "USER_NOTE_GENERATION_MODELS",
        [{"id": "configured-model", "name": "Configured Model"}],
    )

    response = unified_authenticated_client.get("/api/config/available-models")

    assert response.status_code == 200
    payload = response.json()
    assert payload["active_endpoint_id"] == "openrouter"
    assert payload["endpoint_models"] == []
    assert payload["note_generation"] == []
    assert payload["parsing"] == []
    assert payload["slide_parsing"] == []
    assert payload["lecture_parsing"] == []


def test_configured_model_ids_do_not_mask_live_model_discovery_failure():
    handler = GPTHandler()
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://example.com/v1",
        models_url="https://example.com/catalog",
        api_key="test-token",
        default_model="configured-default",
        model_ids=["configured-default", "configured-secondary"],
        is_active=True,
    )
    with (
        patch("app.gateway.catalog.allowed_endpoints", return_value=[provider]),
        patch("app.gateway.catalog._list_models_from_url", return_value=[]) as discover,
    ):
        models = handler.list_models("clerk_testuser", "custom")

    assert models == []
    discover.assert_called_once()


@pytest.mark.parametrize("resolved_address", ["10.10.0.5", "169.254.169.254", "::1"])
def test_custom_models_endpoint_rejects_unsafe_resolved_addresses(monkeypatch, resolved_address):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://catalog.example.com/v1",
        models_url="https://catalog.example.com/models",
        api_key="secret-token",
        default_model="configured-default",
        model_ids=[],
        is_active=True,
    )
    family = socket.AF_INET6 if ":" in resolved_address else socket.AF_INET
    address = (resolved_address, 443, 0, 0) if family == socket.AF_INET6 else (resolved_address, 443)

    with (
        patch("socket.getaddrinfo", return_value=[(family, socket.SOCK_STREAM, 6, "", address)]),
        patch("app.gateway.protocols.httpx.Client") as mock_client,
    ):
        assert gateway_catalog._list_models_from_url(provider) == []

    mock_client.assert_not_called()


def test_custom_models_endpoint_never_follows_redirects():
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://catalog.example.com/v1",
        models_url="https://catalog.example.com/models",
        api_key="secret-token",
        default_model="configured-default",
        model_ids=[],
        is_active=True,
    )
    response = MagicMock()
    response.status_code = 200
    response.json.return_value = {"data": [{"id": "safe-model"}]}
    client = MagicMock()
    client.__enter__.return_value = client
    request = MagicMock()
    client.build_request.return_value = request
    client.send.return_value = response

    with (
        patch(
            "socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))],
        ),
        patch("app.gateway.protocols.httpx.Client", return_value=client) as mock_client,
    ):
        assert gateway_catalog._list_models_from_url(provider) == [{"id": "safe-model", "name": "safe-model"}]

    mock_client.assert_called_once_with(
        timeout=30.0,
        follow_redirects=False,
        trust_env=False,
    )
    client.build_request.assert_called_once_with(
        "GET",
        "https://93.184.216.34:443/models",
        headers={"Authorization": "Bearer secret-token", "Host": "catalog.example.com"},
        extensions={"sni_hostname": "catalog.example.com"},
    )
    client.send.assert_called_once_with(request)


def test_custom_models_endpoint_never_sends_api_key_over_plaintext_http(monkeypatch):
    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://catalog.example.com/v1",
        models_url="http://catalog.example.com/models",
        api_key="secret-token",
        default_model="configured-default",
        model_ids=[],
        is_active=True,
    )

    with (
        patch(
            "socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))],
        ),
        patch("app.gateway.protocols.httpx.Client") as mock_client,
    ):
        assert gateway_catalog._list_models_from_url(provider) == []

    mock_client.assert_not_called()


def test_custom_models_request_pins_the_single_validated_dns_result():
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://catalog.example.com/v1",
        models_url="https://catalog.example.com/models?owned=true",
        api_key="secret-token",
        default_model="configured-default",
        model_ids=[],
        is_active=True,
    )
    public_result = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
    private_rebind = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", 443))]
    client = MagicMock()
    client.__enter__.return_value = client
    client.build_request.return_value = MagicMock()
    response = MagicMock()
    response.status_code = 200
    response.json.return_value = {"data": []}
    client.send.return_value = response

    with (
        patch("socket.getaddrinfo", side_effect=[public_result, private_rebind]) as mock_resolve,
        patch("app.gateway.protocols.httpx.Client", return_value=client),
    ):
        assert gateway_catalog._list_models_from_url(provider) == []

    assert mock_resolve.call_count == 1
    client.build_request.assert_called_once_with(
        "GET",
        "https://93.184.216.34:443/models?owned=true",
        headers={"Authorization": "Bearer secret-token", "Host": "catalog.example.com"},
        extensions={"sni_hostname": "catalog.example.com"},
    )


def test_custom_provider_cannot_enable_an_arbitrary_loopback_models_endpoint(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    provider = EndpointRuntimeConfig(
        endpoint_id="custom-local",
        display_name="Custom Local",
        driver="openai_chat",
        base_url="http://127.0.0.1:9090/v1",
        models_url="http://127.0.0.1:9090/models",
        api_key="secret-token",
        default_model="local-model",
        model_ids=[],
        is_active=True,
    )

    with (
        patch(
            "socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 9090))],
        ),
        patch("app.gateway.protocols.httpx.Client") as mock_client,
    ):
        assert gateway_catalog._list_models_from_url(provider) == []

    mock_client.assert_not_called()


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict | None = None, *, invalid_json: bool = False):
        self.status_code = status_code
        self._payload = payload or {}
        self._invalid_json = invalid_json
        self.headers: dict[str, str] = {}
        self.reason_phrase = ""
        self.text = json.dumps(self._payload)

    def json(self):
        if self._invalid_json:
            raise json.JSONDecodeError("invalid json", "", 0)
        return self._payload


class _FakeClient:
    def __init__(self, upstream: _FakeUpstream):
        self._upstream = upstream

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def get(self, url: str, *, headers=None):
        self._upstream.requests.append(("GET", url, {}))
        if url.endswith("/models"):
            error = self._upstream.catalog_error
            if error == "timeout":
                raise httpx.TimeoutException("timed out")
            if error == "connect-error":
                raise httpx.ConnectError("refused")
            if error == "invalid-json":
                return _FakeResponse(200, invalid_json=True)
            if self._upstream.catalog_status == 200:
                return _FakeResponse(200, {"data": [{"id": "model-a"}, {"id": "model-b"}]})
            return _FakeResponse(self._upstream.catalog_status, {"error": {"message": "denied"}})
        raise AssertionError(f"Unexpected GET {url}")

    def post(self, url: str, *, headers=None, json=None):
        payload = json or {}
        self._upstream.requests.append(("POST", url, payload))
        status = self._upstream.failed_models.get(payload.get("model"), 200)
        if status != 200:
            return _FakeResponse(status, {"error": {"message": "denied"}})
        if url.endswith("/responses"):
            return _FakeResponse(200, {"output_text": "OK", "usage": {"input_tokens": 3, "output_tokens": 1}})
        return _FakeResponse(
            200,
            {"choices": [{"message": {"content": "OK"}}], "usage": {"prompt_tokens": 3, "completion_tokens": 1}},
        )


class _FakeUpstream:
    """Answers catalog and generation requests and counts what the upstream received."""

    def __init__(
        self,
        *,
        catalog_status: int = 200,
        catalog_error: str | None = None,
        failed_models: dict[str, int] | None = None,
    ):
        self.catalog_status = catalog_status
        self.catalog_error = catalog_error
        self.failed_models = failed_models or {}
        self.requests: list[tuple[str, str, dict]] = []

    def new_client(self, timeout: float | None = None):
        return _FakeClient(self)

    def generation_models(self) -> list[str]:
        return [payload["model"] for method, _, payload in self.requests if method == "POST"]


class _NoopMeter:
    def __init__(self, **kwargs):
        self.started = False
        self.recorded = False

    def admit(self):
        pass

    def fail(self, *args, **kwargs):
        pass

    def finish(self, *args, **kwargs):
        return 0


_CATALOG_CONNECTED_MESSAGE = "Connection successful. Choose a model to send it one test request."
_CATALOG_MISSING_MESSAGE = (
    "This service does not provide a model catalog. Choose a model and test again; "
    "that sends one request to the model and may incur charges."
)


def _probe_provider(driver: str) -> EndpointRuntimeConfig:
    return EndpointRuntimeConfig(
        endpoint_id=f"probe-{driver}",
        display_name=f"Probe {driver}",
        driver=driver,
        base_url="http://127.0.0.1:8080/v1",
        models_url="",
        api_key="test-token",
        default_model="model-a",
        model_ids=["model-a", "model-b"],
        is_active=True,
    )


def _check_connection(upstream: _FakeUpstream, driver: str, model: str | None):
    provider = _probe_provider(driver)
    with (
        patch("app.gateway.protocols.new_client", upstream.new_client),
        patch("app.gateway.core.CallMeter", _NoopMeter),
    ):
        return gateway_catalog.test_connection("clerk_testuser", provider.endpoint_id, model=model, config=provider)


@pytest.mark.parametrize("driver", ["openai_chat", "openai_responses"])
@pytest.mark.parametrize("model", [None, "model-a", "model-b"])
def test_connection_test_generates_only_for_the_selected_model(driver, model):
    upstream = _FakeUpstream()

    result = _check_connection(upstream, driver, model)

    assert result["success"] is True
    assert upstream.generation_models() == ([] if model is None else [model])
    if model is None:
        assert result["message"] == _CATALOG_CONNECTED_MESSAGE
        assert [method for method, *_ in upstream.requests] == ["GET"]
    else:
        assert result["message"] == f"Model {model} responded"
        assert result["model"] == model


@pytest.mark.parametrize("driver", ["openai_chat", "openai_responses"])
def test_connection_test_reaches_model_b_when_model_a_is_rejected(driver):
    upstream = _FakeUpstream(failed_models={"model-a": 401})

    result = _check_connection(upstream, driver, "model-b")

    assert result["success"] is True
    assert result["model"] == "model-b"
    assert upstream.generation_models() == ["model-b"]


@pytest.mark.parametrize("driver", ["openai_chat", "openai_responses"])
def test_connection_test_without_a_model_reads_only_the_catalog_when_it_is_missing(driver):
    upstream = _FakeUpstream(catalog_status=404)

    result = _check_connection(upstream, driver, None)

    assert result["success"] is False
    assert result["message"] == _CATALOG_MISSING_MESSAGE
    assert upstream.generation_models() == []
    assert [method for method, *_ in upstream.requests] == ["GET"]


@pytest.mark.parametrize("status", [401, 403])
def test_connection_test_reports_a_catalog_auth_failure(status):
    upstream = _FakeUpstream(catalog_status=status)

    result = _check_connection(upstream, "openai_chat", None)

    assert result["success"] is False
    assert result["message"] == f"Upstream returned HTTP {status}"
    assert upstream.generation_models() == []


def test_chat_connection_test_probes_the_selected_model_when_the_catalog_is_missing():
    upstream = _FakeUpstream(catalog_status=404)

    result = _check_connection(upstream, "openai_chat", "model-b")

    assert result["success"] is True
    assert result["model"] == "model-b"
    assert upstream.generation_models() == ["model-b"]


@pytest.mark.parametrize(
    ("catalog_status", "catalog_error"),
    [(404, None), (405, None), (501, None), (200, "invalid-json")],
    ids=["404", "405", "501", "invalid-json"],
)
def test_connection_test_without_a_model_reports_a_missing_catalog(catalog_status, catalog_error):
    upstream = _FakeUpstream(catalog_status=catalog_status, catalog_error=catalog_error)

    result = _check_connection(upstream, "openai_chat", None)

    assert result["success"] is False
    assert result["message"] == _CATALOG_MISSING_MESSAGE
    assert upstream.generation_models() == []


@pytest.mark.parametrize(
    ("catalog_status", "catalog_error", "expected"),
    [
        (429, None, "Upstream returned HTTP 429"),
        (503, None, "Upstream returned HTTP 503"),
        (200, "timeout", "Upstream request timed out"),
        (200, "connect-error", "Model catalog request failed"),
    ],
    ids=["429", "503", "timeout", "connect-error"],
)
def test_connection_test_without_a_model_reports_a_real_catalog_error(catalog_status, catalog_error, expected):
    upstream = _FakeUpstream(catalog_status=catalog_status, catalog_error=catalog_error)

    result = _check_connection(upstream, "openai_chat", None)

    assert result["success"] is False
    assert result["message"] == expected
    assert upstream.generation_models() == []


@pytest.mark.parametrize(
    ("catalog_status", "catalog_error", "expected"),
    [
        (401, None, "Upstream returned HTTP 401"),
        (403, None, "Upstream returned HTTP 403"),
        (200, "connect-error", "Model catalog request failed"),
    ],
    ids=["401", "403", "connect-error"],
)
def test_connection_test_with_a_model_returns_auth_and_connection_errors_without_probing(
    catalog_status, catalog_error, expected
):
    upstream = _FakeUpstream(catalog_status=catalog_status, catalog_error=catalog_error)

    result = _check_connection(upstream, "openai_chat", "model-b")

    assert result["success"] is False
    assert result["message"] == expected
    assert upstream.generation_models() == []


@pytest.mark.parametrize(
    ("catalog_status", "catalog_error"),
    [(429, None), (503, None), (200, "timeout")],
    ids=["429", "503", "timeout"],
)
def test_connection_test_with_a_model_probes_once_when_the_catalog_is_rate_limited_or_down(
    catalog_status, catalog_error
):
    upstream = _FakeUpstream(catalog_status=catalog_status, catalog_error=catalog_error)

    result = _check_connection(upstream, "openai_chat", "model-b")

    assert result["success"] is True
    assert result["model"] == "model-b"
    assert upstream.generation_models() == ["model-b"]


def test_custom_provider_service_rejects_private_base_url(monkeypatch):
    handler = GPTHandler()
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_responses",
        base_url="http://169.254.169.254/latest",
        models_url="",
        api_key="test-token",
        default_model="configured-model",
        model_ids=[],
        is_active=True,
    )
    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")

    with patch("app.gateway.endpoints.get_endpoint_config", return_value=provider):
        with pytest.raises(GatewayRequestError, match="public HTTPS"):
            handler.get_service_for_user("clerk_testuser", "custom", attribution=CallAttribution("chat"))


def test_custom_provider_service_rejects_private_dns_resolution(monkeypatch):
    handler = GPTHandler()
    provider = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_responses",
        base_url="https://provider.example/v1",
        models_url="",
        api_key="test-token",
        default_model="configured-model",
        model_ids=[],
        is_active=True,
    )
    monkeypatch.setattr(endpoint_config_service.settings, "APP_MODE", "clerk")

    with (
        patch("app.gateway.endpoints.get_endpoint_config", return_value=provider),
        patch(
            "socket.getaddrinfo",
            return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 443))],
        ),
    ):
        with pytest.raises(GatewayRequestError, match="public HTTPS"):
            handler.get_service_for_user("clerk_testuser", "custom", attribution=CallAttribution("chat"))


def test_responses_service_normalizes_sync_usage():
    from app.gateway.endpoints import GatewayEndpoint
    from app.gateway.protocols import openai_responses_complete

    endpoint = GatewayEndpoint(
        provider_id="codexProxy",
        display_name="codexProxy",
        driver="openai_responses",
        protocol="openai_responses",
        base_url="http://127.0.0.1:8080/v1",
        api_key="test-token",
        model="configured-model",
        default_model="configured-model",
    )
    response = MagicMock()
    response.status_code = 200
    response.json.return_value = {
        "output_text": "answer",
        "usage": {"input_tokens": 7, "output_tokens": 3, "total_tokens": 10},
    }
    client = MagicMock()
    client.post.return_value = response
    client.__enter__.return_value = client
    client.__exit__.return_value = False
    with patch("app.gateway.protocols.new_client", return_value=client):
        result = openai_responses_complete(
            endpoint,
            [{"role": "user", "content": "question"}],
            call_id="call_sync",
        )

    assert result["usage"] == {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}


def test_responses_service_emits_structured_stream_usage():
    from app.gateway.capabilities import Capability
    from app.gateway.core import PreparedChat
    from app.gateway.endpoints import GatewayEndpoint
    from app.gateway.service import GatewayChatService

    endpoint = GatewayEndpoint(
        provider_id="codexProxy",
        display_name="codexProxy",
        driver="openai_responses",
        protocol="openai_responses",
        base_url="http://127.0.0.1:8080/v1",
        api_key="test-token",
        model="configured-model",
        default_model="configured-model",
    )
    response = MagicMock()
    response.status_code = 200
    response.iter_lines.return_value = [
        'data: {"type":"response.output_text.delta","delta":"answer"}',
        'data: {"type":"response.output_text.done","text":"answer"}',
        'data: {"type":"response.completed","text":"answer","response":{"output_text":"answer","usage":{"input_tokens":7,"output_tokens":3}}}',
        "data: [DONE]",
    ]
    stream_context = MagicMock()
    stream_context.__enter__.return_value = response
    stream_context.__exit__.return_value = False
    client = MagicMock()
    client.stream.return_value = stream_context
    client.__enter__.return_value = client
    client.__exit__.return_value = False
    service = GatewayChatService(PreparedChat(
        endpoint=endpoint,
        capability=Capability.CHAT,
        clerk_user_id="clerk_testuser",
        attribution=CallAttribution("chat"),
    ))

    with patch("app.gateway.protocols.new_client", return_value=client):
        chunks = list(
            service.generate_response_stream(
                messages=[{"role": "user", "content": "question"}],
                model="configured-model",
            )
        )

    assert chunks[0] == "answer"
    usage = json.loads(chunks[-1].removeprefix("[USAGE]:"))
    assert set(usage) == {"prompt_tokens", "completion_tokens", "call_id", "amount"}
    assert (usage["prompt_tokens"], usage["completion_tokens"]) == (7, 3)
    assert usage["call_id"].startswith("call_")


def test_paper_reader_translation_uses_gpt_handler(tmp_path, monkeypatch):
    from app.kernel.recipe_runner import RunOptions
    from app.paper_reader.translation_recipe import generate_and_store_translations
    from app.paper_reader.translation_schemas import (
        PaperReaderTranslationBlockRequest,
        PaperReaderTranslationGenerateRequest,
    )

    monkeypatch.setattr(
        "app.paper_reader.translation_service.resolve_user_task_folder",
        lambda _username, _task_id: str(tmp_path),
    )
    monkeypatch.setattr(
        "app.paper_reader.translation_service.translation_source_exists",
        lambda _username, _task_id: True,
    )

    mock_response = {
        "choices": [{"message": {"content": "翻译结果"}}],
        "usage": {"total_tokens": 10},
    }
    with patch("app.llm.gpt_handler.gpt_handler.generate_response", return_value=mock_response) as mock_generate:
        store, _failures = generate_and_store_translations(
            username="testuser",
            task_id="task-1",
            options=RunOptions(
                clerk_user_id="clerk_testuser", endpoint="codexProxy", model="gpt-5.5", task_id="task-1", effort=None
            ),
            request=PaperReaderTranslationGenerateRequest(
                file_name="paper.md",
                model="gpt-5.5",
                target_language="zh-CN",
                blocks=[PaperReaderTranslationBlockRequest(id="block-1", text="Source text")],
            ),
        )

    assert store["blocks"]["block-1"]["translated_text"] == "翻译结果"
    mock_generate.assert_called_once()
    assert mock_generate.call_args.kwargs["provider_id"] == "codexProxy"
    assert mock_generate.call_args.kwargs["attribution"] == CallAttribution("translation", task_id="task-1")


@pytest.mark.parametrize(
    "method,path,expected_status",
    [("GET", "models", 404), ("POST", "test", 403)],
)
def test_restricted_catalog_and_probe_stay_closed_for_hosted_regular_users(
    monkeypatch, unified_authenticated_client, method, path, expected_status
):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with patch("app.gateway.protocols.new_client") as build:
        response = unified_authenticated_client.request(
            method, f"/api/config/endpoints/openrouter/{path}"
        )
    assert response.status_code == expected_status
    build.assert_not_called()


def test_restricted_catalog_stays_closed_for_hosted_regular_users(monkeypatch, unified_authenticated_client):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    with patch("app.gateway.protocols.new_client") as build:
        response = unified_authenticated_client.get("/api/config/endpoints/openrouter/models")
    assert response.status_code == 404
    build.assert_not_called()
