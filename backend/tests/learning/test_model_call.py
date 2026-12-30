"""The learning model call: purpose effort, billing attribution and rejected-parameter retry."""

from __future__ import annotations

import pytest

from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.gateway.errors import AgentProviderError, UpstreamError
from app.learning.model_call import ModelChoice, ModelReplyError, call_model
from app.llm.reply import MODEL_ERROR, NO_REPLY, REFUSED, TRUNCATED
from tests.learning.test_quiz_routes import NOTE, TASK, create, quiz_reply, stored_sets

REPLY = {"choices": [{"message": {"content": "answer"}}]}


class FakeService:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls: list[dict] = []

    def generate_response(self, **kwargs):
        self.calls.append(kwargs)
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def install(monkeypatch, *outcomes):
    service = FakeService(outcomes)
    monkeypatch.setattr("app.gateway.service.get_chat_service", lambda *a, **k: service)
    return service


def ask(model: str = "glm-5.3-flash", purpose: str = "knowledge_suggestion") -> str:
    return call_model(
        ModelChoice("clerk_user", "pi", model),
        [{"role": "user", "content": "hello"}],
        purpose=purpose,
        max_tokens=100,
    )


def test_knowledge_suggestion_sends_registered_low_effort_to_any_model(monkeypatch):
    service = install(monkeypatch, REPLY)

    assert ask() == "answer"

    assert service.calls[0]["reasoning_effort"] == "low"


def test_other_purposes_keep_the_model_family_effort_rule(monkeypatch):
    service = install(monkeypatch, REPLY, REPLY)

    assert ask("glm-5.3-flash", purpose="quiz_generation") == "answer"
    assert ask("claude-opus-5-5", purpose="quiz_generation") == "answer"

    assert "reasoning_effort" not in service.calls[0]
    assert service.calls[1]["reasoning_effort"] == "low"


def test_an_upstream_400_for_effort_retries_once_without_it(monkeypatch):
    service = install(monkeypatch, UpstreamError("bad param", upstream_status=400), REPLY)

    assert ask() == "answer"

    assert len(service.calls) == 2
    assert service.calls[0]["reasoning_effort"] == "low"
    assert "reasoning_effort" not in service.calls[1]


def test_other_errors_are_not_retried(monkeypatch):
    service = install(monkeypatch, UpstreamError("unavailable", upstream_status=500))

    with pytest.raises(UpstreamError):
        ask()

    assert len(service.calls) == 1


@pytest.mark.parametrize(
    ("response", "problem"),
    [
        ({"choices": [{"message": {"content": "half an answer"}, "finish_reason": "length"}]}, TRUNCATED),
        ({"choices": [{"message": {"content": "no"}, "finish_reason": "refusal"}]}, REFUSED),
        ({"choices": [{"message": {"content": "no"}, "finish_reason": "content_filter"}]}, REFUSED),
        ({"choices": [{"message": {"content": "no", "refusal": "I cannot help"}}]}, REFUSED),
        ({"error": {"message": "upstream failed"}}, MODEL_ERROR),
        ({"choices": [{"error": {"message": "upstream failed"}, "finish_reason": "error"}]}, MODEL_ERROR),
        ({"choices": [{"message": {"content": "no"}, "finish_reason": "error"}]}, MODEL_ERROR),
        ({}, NO_REPLY),
        ({"choices": []}, NO_REPLY),
    ],
)
def test_a_reply_that_is_not_finished_raises_without_another_request(monkeypatch, response, problem):
    service = install(monkeypatch, response)

    with pytest.raises(ModelReplyError) as caught:
        ask()

    assert str(caught.value) == problem
    assert len(service.calls) == 1


def test_an_agent_provider_error_is_not_retried_at_http_400(monkeypatch):
    error = AgentProviderError("capability_unsupported", "effort is not supported", provider="claude")
    error.status_code = 400
    service = install(monkeypatch, error)

    with pytest.raises(AgentProviderError):
        ask()

    assert len(service.calls) == 1


def chat_reply(content: str, finish_reason: str = "stop") -> dict:
    return {
        "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": finish_reason}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 100},
    }


@pytest.mark.usefixtures("configured_platform_provider")
@pytest.mark.parametrize(
    "response",
    [
        chat_reply(quiz_reply(), "length"),
        chat_reply(quiz_reply(), "refusal"),
        chat_reply(quiz_reply(), "content_filter"),
        {"error": {"message": "upstream failed"}},
    ],
)
def test_quiz_generation_stores_nothing_for_an_unfinished_reply(learner, teacher, monkeypatch, response):
    learner.put_note(TASK, NOTE)
    teacher.point("TLB")
    client = learner.client()
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: base_url)
    monkeypatch.setattr(protocols, "openai_chat_complete", lambda *args, **kwargs: response)

    result = create(client)

    assert (result.status_code, result.json()["detail"]["code"]) == (502, "quiz_malformed")
    assert stored_sets(learner) == []
