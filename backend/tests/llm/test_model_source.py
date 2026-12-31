"""Source strings separate Endpoint ids from agent sources."""

from __future__ import annotations

import pytest

from app.llm.model_source import (
    AGENT_SOURCE_PREFIX,
    agent_provider_id,
    agent_source,
    join_source,
    split_source,
)


def test_agent_source_round_trips_through_agent_provider_id():
    assert AGENT_SOURCE_PREFIX == "agent:"
    source = agent_source("codex")
    assert source == "agent:codex"
    assert agent_provider_id(source) == "codex"


@pytest.mark.parametrize("source", [None, "", "   ", "codex", "claude", "builtin", "agent", "agent:"])
def test_endpoint_ids_and_empty_values_have_no_agent_provider(source):
    assert agent_provider_id(source) is None


def test_agent_provider_id_trims_whitespace_and_keeps_custom_ids():
    assert agent_provider_id(" agent:my-agent ") == "my-agent"
    assert agent_source("my-agent") == "agent:my-agent"


@pytest.mark.parametrize(
    ("provider_id", "endpoint_id", "source"),
    [
        ("pi", "openrouter", "openrouter"),
        ("claude", "", "agent:claude"),
        ("my-agent", "", "agent:my-agent"),
    ],
)
def test_join_and_split_source_round_trip(provider_id, endpoint_id, source):
    assert join_source(provider_id, endpoint_id) == source
    assert split_source(source) == (provider_id, endpoint_id)
