"""Stream usage signals keep the token totals reported by external Agents."""

import json

from app.gateway.service import _stream_usage_json


def test_http_usage_keeps_the_prompt_and_completion_payload():
    payload = json.loads(
        _stream_usage_json(
            {
                "prompt_tokens": 10,
                "completion_tokens": 2,
                "cached_tokens": 4,
                "call_id": "call_http",
                "amount": 0.0,
            }
        )
    )

    assert payload == {
        "prompt_tokens": 10,
        "completion_tokens": 2,
        "cached_tokens": 4,
        "call_id": "call_http",
        "amount": 0.0,
    }


def test_external_agent_usage_prefers_its_reported_total():
    payload = json.loads(
        _stream_usage_json(
            {"input_tokens": 7, "output_tokens": 3, "total_tokens": 15, "call_id": "call_agent", "amount": 0.0}
        )
    )

    assert payload == {"total_tokens": 15, "call_id": "call_agent", "amount": 0.0}


def test_external_agent_usage_sums_the_reported_token_columns():
    payload = json.loads(
        _stream_usage_json(
            {
                "input_tokens": 7,
                "output_tokens": 3,
                "cache_read_input_tokens": 5,
                "cache_creation_input_tokens": 2,
                "call_id": "call_agent",
            }
        )
    )

    assert payload == {"total_tokens": 17, "call_id": "call_agent"}


def test_external_agent_usage_without_token_counts_omits_the_total():
    payload = json.loads(_stream_usage_json({"call_id": "call_agent", "amount": 0.0}))

    assert payload == {"call_id": "call_agent", "amount": 0.0}


def test_external_agent_usage_keeps_a_reported_zero_total():
    payload = json.loads(_stream_usage_json({"input_tokens": 0, "call_id": "call_agent"}))

    assert payload == {"total_tokens": 0, "call_id": "call_agent"}
