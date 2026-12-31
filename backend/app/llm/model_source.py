"""Source strings for model calls: an Endpoint id or ``agent:<provider_id>``."""

from __future__ import annotations

AGENT_SOURCE_PREFIX = "agent:"
PI_PROVIDER_ID = "pi"


def agent_source(provider_id: str) -> str:
    """The source string for an external Agent Provider."""
    return f"{AGENT_SOURCE_PREFIX}{provider_id}"


def agent_provider_id(source: str | None) -> str | None:
    """The Agent Provider id behind an agent source; Endpoint ids and empty values return None."""
    text = (source or "").strip()
    if not text.startswith(AGENT_SOURCE_PREFIX):
        return None
    provider_id = text[len(AGENT_SOURCE_PREFIX) :].strip()
    return provider_id or None


def join_source(provider_id: str, endpoint_id: str) -> str:
    """The source string for a Provider and Endpoint pair."""
    provider = (provider_id or "").strip()
    endpoint = (endpoint_id or "").strip()
    if provider == PI_PROVIDER_ID:
        return endpoint
    if not provider:
        return ""
    return agent_source(provider)


def split_source(source: str) -> tuple[str, str]:
    """Split a source string into ``(provider_id, endpoint_id)``."""
    text = (source or "").strip()
    provider_id = agent_provider_id(text)
    if provider_id is not None:
        return provider_id, ""
    return PI_PROVIDER_ID, text
