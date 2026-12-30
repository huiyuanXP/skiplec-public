"""Exercise the billable model review through artifact.score."""

import json
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

import app.operation_catalog  # noqa: F401
from app.auth.dependencies import CurrentUser
from app.gateway.errors import InsufficientBalanceError, UpstreamTimeoutError
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.note_generation import note_quality, note_validator
from app.note_generation.step_inputs import NoteSources

_DIMENSIONS = ("coverage", "faithfulness", "structure", "clarity", "citation_usefulness")
_CALLER = OperationCaller.session(CurrentUser(username="reader", clerk_user_id="reader", role="user"))


def _score(note="# Topic"):
    return execute_operation(
        "artifact.score",
        {
            "workspace": "users/reader/tasks/lecture",
            "kind": "note.final",
            "key": "note",
            "content": note,
            "model": "judge",
        },
        _CALLER,
    )


def _scores(*values):
    return {
        key: {"score": value, "reason": "无法判断。" if value is None else "Material covered."}
        for key, value in zip(_DIMENSIONS, values, strict=True)
    }


def _reply(content, finish="stop", refusal=None):
    return {
        "choices": [{"message": {"content": content, "refusal": refusal}, "finish_reason": finish}],
        "usage": {"prompt_tokens": 90, "completion_tokens": 40},
    }


@pytest.fixture
def generate(monkeypatch):
    empty = NoteSources({}, {}, [], "", "", {}, ())
    monkeypatch.setattr(note_validator, "load_note_sources", Mock(return_value=empty))
    monkeypatch.setattr(note_validator, "read_json_artifact", Mock(return_value=None))
    monkeypatch.setattr(note_quality, "resolve_endpoint_for_dispatch", lambda user, provider, model: "test")
    monkeypatch.setattr(note_quality, "validate_user_model_access", Mock())
    monkeypatch.setattr(note_quality, "check_negative_balance", Mock())
    gateway = Mock()
    monkeypatch.setattr(note_quality, "get_chat_service", gateway)
    return gateway.return_value.generate_response


@pytest.mark.parametrize("values, overall", [((1, 5, None, 4, 3), 3.25), ((None,) * 5, None)])
def test_judged_dimensions_only_contribute_to_the_average(generate, values, overall):
    scores = _scores(*values)
    generate.return_value = _reply(json.dumps(scores))
    result = _score()
    generate.assert_called_once()
    schema = generate.call_args.kwargs["response_format"]["json_schema"]["schema"]
    assert set(schema["required"]) == set(_DIMENSIONS)
    # A pattern would hold constrained decoders to a one-character reason.
    assert "pattern" not in json.dumps(schema)
    assert result.artifact is None
    quality = result.quality
    assert quality["status"] == "scored" and quality["model"] == "judge"
    assert quality["scores"] == scores and quality["overall"] == overall
    assert quality["usage"]["input_tokens"] == 90 and quality["usage"]["output_tokens"] == 40


_VALID = json.dumps(_scores(5, 5, 5, 5, 5))


@pytest.mark.parametrize(
    "raw",
    [{"status": "incomplete"}, {"output": [{"content": [{"type": "refusal"}]}]}],
)
def test_responses_status_takes_precedence_over_parsable_content(generate, raw):
    note_quality.get_chat_service.return_value.prepared.endpoint.protocol = "openai_responses"
    generate.return_value = {**_reply(_VALID), "raw_response": raw}
    result = _score()
    generate.assert_called_once()
    assert generate.call_args.kwargs["text"]["format"]["type"] == "json_schema"
    assert result.quality["status"] == "unavailable"


@pytest.mark.parametrize(
    "reply",
    [
        _reply("  "),
        _reply("not JSON"),
        _reply("{}"),
        _reply(_VALID, finish="length"),
        _reply(_VALID, finish="content_filter"),
        _reply(_VALID, refusal="Unable to comply"),
        _reply(_VALID.replace("Material covered.", " ")),
        _reply(json.dumps(_scores(0, 3, 4, 1, 2))),
        _reply(json.dumps(_scores(6, 3, 4, 1, 2))),
        _reply(json.dumps(_scores(True, 3, 4, 1, 2))),
        _reply(json.dumps(_scores(2.5, 3, 4, 1, 2))),
        _reply(json.dumps(_scores("3", 3, 4, 1, 2))),
        {"choices": []},
    ],
)
def test_invalid_reply_ends_the_review(generate, reply):
    generate.return_value = reply
    result = _score()
    generate.assert_called_once()
    assert result.quality["status"] == "unavailable" and result.quality["reason"]


def test_timeout_ends_the_review(generate):
    generate.side_effect = UpstreamTimeoutError("Timeout")
    result = _score()
    generate.assert_called_once()
    assert result.quality == {"status": "unavailable", "reason": "upstream_timeout"}


@pytest.mark.parametrize(
    "guard, code", [("resolve_endpoint_for_dispatch", 400), ("validate_user_model_access", 403), ("check_negative_balance", 402)]
)
def test_dispatch_refusals_reach_the_caller_before_generation(monkeypatch, generate, guard, code):
    monkeypatch.setattr(note_quality, guard, Mock(side_effect=HTTPException(code, "Denied")))
    with pytest.raises(OperationError) as error:
        _score()
    assert error.value.status_code == code
    generate.assert_not_called()


def test_gateway_billing_refusal_propagates(generate):
    generate.side_effect = InsufficientBalanceError("Insufficient balance")
    with pytest.raises(InsufficientBalanceError):
        _score()
    generate.assert_called_once()


def test_unreadable_extracted_text_stops_review_before_billing(generate):
    note_validator.read_json_artifact.return_value = (Mock(), None)
    result = _score()
    assert result.quality == {"status": "unavailable", "reason": "unreadable_slides"}
    generate.assert_not_called()


def test_review_uses_descriptions_and_supplements_missing_pages_with_extracted_text(generate):
    slides = {"d6bc70c6_001": "Analysis", "d6bc70c6_002": " "}
    note_validator.load_note_sources.return_value = NoteSources(slides, {}, [], "", "", {}, ())
    text = {"d6bc70c6_001": "Duplicate", "d6bc70c6_002": "Embedded", "d6bc70c6_003": "Extra"}
    note_validator.read_json_artifact.return_value = (Mock(), text)
    generate.return_value = _reply(_VALID)
    _score()
    prompt = generate.call_args.kwargs["messages"][1]["content"]
    assert "Analysis" in prompt and "Duplicate" not in prompt
    assert "Embedded" in prompt and "Extra" in prompt


def test_prompt_reserves_space_for_each_source_and_identifies_truncation(generate):
    long = "&" * 20_000
    slides = {f"page_{i}": f"Slide {i} {long}" for i in range(40)}
    sources = NoteSources(slides, {}, [], "Speech " + long, "txt", {}, ())
    note_validator.load_note_sources.return_value = sources
    generate.return_value = _reply(_VALID)
    result = _score("Note " + long)
    prompt = generate.call_args.kwargs["messages"][1]["content"]
    assert "Slide 0" in prompt and "Slide 1" in prompt and "Slide 39" not in prompt
    assert "Speech " in prompt and "Note " in prompt and len(prompt) < 49_000
    assert {"slides[1]", "slides", "transcript", "note"} <= set(result.quality["truncated"])
