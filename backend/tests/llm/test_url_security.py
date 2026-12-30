import socket
from unittest.mock import patch

import pytest

from app.llm import url_security
from app.llm.url_security import validate_provider_base_url, validate_provider_models_url

GATEWAY_URL = "https://gateway.example.test/v1"


@pytest.fixture(autouse=True)
def hosted_mode(monkeypatch):
    monkeypatch.setattr(type(url_security.settings), "is_local_mode", property(lambda self: False))


def _resolves_to(address):
    return patch(
        "socket.getaddrinfo",
        return_value=[(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))],
    )


def test_gateway_https_url_passes_when_it_resolves_publicly():
    with _resolves_to("93.184.216.34"):
        validate_provider_base_url(GATEWAY_URL)


def test_gateway_plain_http_url_is_rejected():
    with pytest.raises(ValueError, match="must use public HTTPS"):
        validate_provider_base_url("http://93.184.216.34:8080/v1")


@pytest.mark.parametrize("validate", [validate_provider_base_url, validate_provider_models_url])
def test_loopback_http_requires_local_mode(monkeypatch, validate):
    url = "http://127.0.0.1:8080/v1"
    with pytest.raises(ValueError, match="must use public HTTPS"):
        validate(url)
    monkeypatch.setattr(type(url_security.settings), "is_local_mode", property(lambda self: True))
    validate(url)


def test_private_resolution_is_rejected_as_non_public():
    with _resolves_to("10.0.0.5"), pytest.raises(ValueError, match="resolve to a public"):
        validate_provider_base_url(GATEWAY_URL)


def test_dns_failure_is_rejected_with_a_resolution_error():
    with (
        patch("socket.getaddrinfo", side_effect=socket.gaierror("temporary failure")),
        pytest.raises(ValueError, match="could not be resolved") as excinfo,
    ):
        validate_provider_base_url(GATEWAY_URL)

    assert "public" not in str(excinfo.value)


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8000/v1",
        "http://localhost.:8000/v1",
        "http://whisper.localhost/v1",
        "http://server.local/v1",
        "http://gpu.internal:9000/v1",
        "http://whisper:9000/v1",
        "http://127.0.0.1:8000/v1",
        "http://10.1.2.3/v1",
        "http://192.168.1.20/v1",
        "http://172.16.0.5/v1",
        "http://169.254.10.2/v1",
        "http://[::1]:8000/v1",
        "http://[fe80::1]/v1",
        "http://[fd00::1]/v1",
    ],
)
def test_private_addresses_are_detected_without_dns(url, monkeypatch):
    monkeypatch.setattr("socket.getaddrinfo", lambda *a, **k: pytest.fail("must not resolve DNS"))
    assert url_security.is_private_address(url)


@pytest.mark.parametrize(
    "url",
    [
        "https://api.openai.com/v1",
        "https://api.mistral.ai/v1",
        "https://campus.example.test/v1",
        "https://8.8.8.8/v1",
        "https://[2001:4860:4860::8888]/v1",
        "https://local.example.com/v1",
        "not a url",
        "",
    ],
)
def test_public_addresses_are_not_private(url):
    assert not url_security.is_private_address(url)
