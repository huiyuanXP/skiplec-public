"""Source strings for model calls: an Endpoint id or ``agent:<provider_id>``."""

from __future__ import annotations

AGENT_SOURCE_PREFIX = "agent:"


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
