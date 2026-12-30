"""Outbound provider URL validation for server-side LLM requests."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlparse

from app.core.config import settings

_PRIVATE_SUFFIXES = (".localhost", ".local", ".internal")


def is_private_address(url: str) -> bool:
    """Whether the URL host is a local or private literal address, without resolving DNS."""
    host = (urlparse(url).hostname or "").strip().rstrip(".").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(_PRIVATE_SUFFIXES):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host
    return address.is_private or address.is_loopback or address.is_link_local


def validate_provider_base_url(base_url: str) -> None:
    """Reject provider URLs that would turn the API into an SSRF proxy."""
    parsed = urlparse(base_url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Provider base URL must be a valid HTTP(S) URL")

    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise ValueError("Provider base URL must be a valid HTTP(S) URL") from exc

    if settings.is_local_mode:
        return
    if parsed.scheme != "https":
        raise ValueError("Provider base URL must use public HTTPS")

    try:
        resolved = {
            ipaddress.ip_address(address[4][0])
            for address in socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)
        }
    except (OSError, ValueError) as exc:
        raise ValueError("Provider base URL host could not be resolved") from exc
    if not resolved or not all(address.is_global for address in resolved):
        raise ValueError("Provider base URL must resolve to a public HTTPS address")


def validate_provider_models_url(models_url: str) -> None:
    """Reject credential-bearing model catalogs that would use plaintext HTTP."""
    parsed = urlparse(models_url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise ValueError("Models endpoint must use http:// or https://")

    try:
        _ = parsed.port
    except ValueError as exc:
        raise ValueError("Models endpoint must use http:// or https://") from exc

    if settings.is_local_mode:
        return
    if parsed.scheme != "https":
        raise ValueError("Models endpoint must use public HTTPS")
