"""Integration coverage for the authenticated pi Agent model proxy."""

import json
from unittest.mock import MagicMock, patch

import pytest
from sqlmodel import Session, select

from app.chat import routes as chat_routes
from app.chat.instructions import CHAT_SYSTEM_RULES
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, PlatformProviderConfig, UsageEvent
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols as gateway_protocols
from app.gateway import vendors
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.core import PreparedChat
from app.gateway.endpoints import GatewayEndpoint
from app.gateway.errors import InsufficientBalanceError
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

pytestmark = pytest.mark.usefixtures("self_hosted_edition")


def _proxy_request(*, provider: str = "test-endpoint") -> dict:
    return {
        "model": {
            "id": "test-model",
            "name": "Test model",
            "api": "openai-completions",
            "provider": provider,
            "baseUrl": "https://browser-supplied.invalid/v1",
            "reasoning": False,
            "input": ["text"],
            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
            "contextWindow": 128000,
            "maxTokens": 4096,
        },
        "context": {
            "systemPrompt": "Answer from the current document.",
            "messages": [
                {
                    "role": "user",
                    "content": [{"type": "text", "text": "Explain entropy"}],
                    "timestamp": 1,
                }
            ],
            "tools": [
                {
                    "name": "read_current_document",
                    "description": "Read bounded context from the current document.",
                    "parameters": {
                        "type": "object",
                        "properties": {"query": {"type": "string"}},
                        "required": ["query"],
                        "additionalProperties": False,
                    },
                }
            ],
        },
        "options": {"temperature": 0.2, "maxTokens": 1000},
    }


def _sse_events(response) -> list[dict]:
    return [json.loads(line.removeprefix("data: ")) for line in response.text.splitlines() if line.startswith("data: ")]


class _FakeResponse:
    def __init__(
        self,
        lines: list[str] | None = None,
        *,
        status_code: int = 200,
        text: str = "",
        json_data: dict | None = None,
    ):
        self.lines = lines or []
        self.status_code = status_code
        self.text = text
        self.reason_phrase = ""
        self.headers = {}
        self._json_data = json_data

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self):
        return self.text.encode()

    def iter_lines(self):
        return iter(self.lines)

    def json(self):
        if self._json_data is not None:
            return self._json_data
        return json.loads(self.text)


def _gateway_client(*, lines: list[str] | None = None, json_data: dict | None = None) -> MagicMock:
    client = MagicMock()
    client.__enter__.return_value = client
    client.stream.return_value = _FakeResponse(lines)
    client.post.return_value = _FakeResponse(
        json_data=json_data or {"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}], "usage": {}}
    )
    return client


def _prepared(
    *,
    driver: str = "openai_chat",
    provider_id: str = "test-endpoint",
    base_url: str = "https://gateway.example/v1",
    model: str = "test-model",
    capability: Capability = Capability.CHAT,
    max_output_tokens: int | None = None,
) -> PreparedChat:
    endpoint = GatewayEndpoint(
        provider_id=provider_id,
        display_name=provider_id,
        driver=driver,
        protocol=driver,
        base_url=base_url,
        api_key="gateway-secret",
        model=model,
        default_model=model,
        model_ids=(model,),
        max_output_tokens=max_output_tokens,
    )
    return PreparedChat(
        endpoint=endpoint,
        capability=capability,
        clerk_user_id="clerk_pi_proxy",
        attribution=CallAttribution("chat"),
    )


def _install_gateway(monkeypatch, *, prepared: PreparedChat, client: MagicMock) -> MagicMock:
    prepare = MagicMock(return_value=prepared)
    monkeypatch.setattr(chat_routes, "prepare_chat", prepare)
    monkeypatch.setattr(gateway_protocols, "new_client", lambda *_args, **_kwargs: client)
    return prepare


def _openai_sse(*chunks: dict) -> list[str]:
    return [f"data: {json.dumps(chunk)}" for chunk in chunks] + ["data: [DONE]"]


def test_pi_proxy_streams_tool_call_without_accepting_browser_provider_credentials(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [
                    {
                        "delta": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_context_1",
                                    "function": {
                                        "name": "read_current_document",
                                        "arguments": '{"query":"entro',
                                    },
                                }
                            ],
                        },
                        "finish_reason": None,
                    }
                ]
            },
            {
                "choices": [
                    {
                        "delta": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": None,
                                    "function": {"name": None, "arguments": 'py"}'},
                                }
                            ],
                        },
                        "finish_reason": None,
                    }
                ]
            },
            {
                "choices": [
                    {
                        "delta": {"content": None, "tool_calls": None},
                        "finish_reason": "tool_calls",
                    }
                ],
                "usage": {"prompt_tokens": 12, "completion_tokens": 5},
            },
        )
    )
    prepare = _install_gateway(monkeypatch, prepared=_prepared(), client=gateway_client)

    response = client.post("/api/chat/pi/api/stream", json=_proxy_request())

    assert response.status_code == 200
    events = _sse_events(response)
    assert [event["type"] for event in events] == [
        "start",
        "toolcall_start",
        "toolcall_delta",
        "toolcall_delta",
        "toolcall_end",
        "done",
    ]
    assert events[0] == {"type": "start"}
    assert events[1] == {
        "type": "toolcall_start",
        "contentIndex": 0,
        "id": "call_context_1",
        "toolName": "read_current_document",
    }
    assert "".join(event["delta"] for event in events if event["type"] == "toolcall_delta") == '{"query":"entropy"}'
    assert events[-2] == {"type": "toolcall_end", "contentIndex": 0}
    assert events[-1]["reason"] == "toolUse"
    assert events[-1]["usage"]["input"] == 12
    assert events[-1]["usage"]["cost"]["total"] == 0.0
    assert events[-1]["callId"].startswith("call_")
    assert events[-1]["usage"]["callId"] == events[-1]["callId"]

    assert prepare.call_args.args[1:] == ("test-endpoint", "test-model", Capability.CHAT)
    assert prepare.call_args.kwargs["attribution"] == CallAttribution("chat")
    _, request_url = gateway_client.stream.call_args.args
    request_kwargs = gateway_client.stream.call_args.kwargs
    request_headers = request_kwargs["headers"]
    request_payload = request_kwargs["json"]
    assert request_url == "https://gateway.example/v1/chat/completions"
    assert request_headers["Authorization"] == "Bearer gateway-secret"
    assert request_payload["model"] == "test-model"
    assert request_payload["messages"][0]["role"] == "system"
    assert CHAT_SYSTEM_RULES in request_payload["messages"][0]["content"]
    assert request_payload["tools"][0]["function"]["name"] == "read_current_document"
    assert "https://browser-supplied.invalid" not in json.dumps(request_payload)


def test_pi_proxy_requires_an_explicit_output_limit(authenticated_client_with_user, monkeypatch):
    client, _ = authenticated_client_with_user
    request = _proxy_request()
    request["options"].pop("maxTokens")
    prepare = MagicMock()
    monkeypatch.setattr(chat_routes, "prepare_chat", prepare)

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 422
    prepare.assert_not_called()


@pytest.fixture
def reasoning_vendor(monkeypatch):
    monkeypatch.setattr(settings, "LOW_EFFORT_HOSTS", "first.example.test, , Campus.Example.Test. ")


def test_low_effort_hosts_default_to_empty(monkeypatch):
    default = type(settings).model_fields["LOW_EFFORT_HOSTS"].default
    assert default == ""
    monkeypatch.setattr(settings, "LOW_EFFORT_HOSTS", default)
    assert vendors.vendor_features("https://campus.example.test/v1").minimal_effort == ()


@pytest.mark.usefixtures("reasoning_vendor")
@pytest.mark.parametrize(
    ("host", "endpoint_id", "model", "expected"),
    [
        ("campus.example.test", "custom-lab", "deepseek-v4.1-flash", "none"),
        ("campus.example.test", "custom-lab", "glm-5.3-flash", "low"),
        ("campus.example.test", "custom-lab", "gpt-oss-120b", "low"),
        ("api.campus.example.test", "custom", "Qwen3.8:27b", "low"),
        ("first.example.test", "custom", "glm-5.3-flash", "low"),
        ("campus.example.test", "custom-lab", "another-model", None),
        ("other.example", "lab", "glm-5.3-flash", None),
        ("xcampus.example.test", "lab", "deepseek-v4.1-flash", None),
    ],
)
def test_pi_proxy_bounds_thinking_for_lab_reasoning_models(
    authenticated_client_with_user,
    monkeypatch,
    host,
    endpoint_id,
    model,
    expected,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [{"delta": {"content": "ok", "tool_calls": None}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(base_url=f"https://{host}/v1", provider_id=endpoint_id, model=model),
        client=gateway_client,
    )
    request = _proxy_request(provider=endpoint_id)
    request["model"]["id"] = model
    request["options"]["reasoning"] = "minimal"

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 200
    assert gateway_client.stream.call_args.kwargs["json"].get("reasoning_effort") == expected


@pytest.mark.usefixtures("reasoning_vendor")
@pytest.mark.parametrize("effort", ["none", "medium", "max"])
def test_pi_proxy_sends_the_selected_thinking_effort(
    authenticated_client_with_user,
    monkeypatch,
    effort,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [{"delta": {"content": "ok", "tool_calls": None}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(base_url="https://campus.example.test/v1", provider_id="lab", model="glm-5.3-flash"),
        client=gateway_client,
    )
    request = _proxy_request(provider="lab")
    request["model"]["id"] = "glm-5.3-flash"
    request["model"]["effort"] = effort
    request["options"]["reasoning"] = "minimal"

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 200
    assert gateway_client.stream.call_args.kwargs["json"].get("reasoning_effort") == effort


@pytest.mark.usefixtures("reasoning_vendor")
@pytest.mark.parametrize(
    "model",
    [
        "deepseek-v4.1-flash",
        "glm-5.3-flash",
        "gpt-oss-120b",
        "qwen3.8:27b",
        "another-model",
    ],
)
def test_pi_proxy_keeps_lab_default_thinking_for_plain_chat(
    authenticated_client_with_user,
    monkeypatch,
    model,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [{"delta": {"content": "ok", "tool_calls": None}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(base_url="https://campus.example.test/v1", provider_id="lab", model=model),
        client=gateway_client,
    )
    request = _proxy_request(provider="lab")
    request["model"]["id"] = model
    request["options"]["maxTokens"] = 2048

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 200
    payload = gateway_client.stream.call_args.kwargs["json"]
    assert "reasoning_effort" not in payload
    assert payload["max_tokens"] == 2048


def test_pi_proxy_reports_a_length_stop_reason_and_caps_the_request_at_the_endpoint_limit(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [
                    {
                        "delta": {"content": "Partial answer", "tool_calls": None},
                        "finish_reason": "length",
                    }
                ],
                "usage": {"prompt_tokens": 5, "completion_tokens": 1000},
            }
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(provider_id="openrouter", max_output_tokens=512),
        client=gateway_client,
    )
    request = _proxy_request(provider="openrouter")
    request["options"]["maxTokens"] = 1000

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 200
    events = _sse_events(response)
    assert "".join(event["delta"] for event in events if event["type"] == "text_delta") == "Partial answer"
    assert events[-1]["type"] == "done" and events[-1]["reason"] == "length"
    assert gateway_client.stream.call_args.kwargs["json"]["max_tokens"] == 512


def test_pi_proxy_stops_a_truncated_tool_call_before_it_can_run(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [
                    {
                        "delta": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_partial",
                                    "function": {
                                        "name": "read_current_document",
                                        "arguments": '{"query":"transla',
                                    },
                                }
                            ],
                        },
                        "finish_reason": "length",
                    }
                ],
                "usage": {"prompt_tokens": 5, "completion_tokens": 1000},
            }
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(provider_id="openrouter"),
        client=gateway_client,
    )

    response = client.post("/api/chat/pi/api/stream", json=_proxy_request(provider="openrouter"))

    assert response.status_code == 200
    events = _sse_events(response)
    assert [event["type"] for event in events] == ["start", "done"]
    assert events[-1]["reason"] == "length"


def test_pi_proxy_requires_authentication(client, monkeypatch):
    """The hosted edition rejects unauthenticated requests."""
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    response = client.post("/api/chat/pi/api/stream", json=_proxy_request())

    assert response.status_code == 401


def test_pi_proxy_streams_text_and_reports_provider_errors(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [
                    {
                        "delta": {"content": "Entropy ", "tool_calls": None},
                        "finish_reason": None,
                    }
                ]
            },
            {
                "choices": [
                    {
                        "delta": {"content": "increases.", "tool_calls": None},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 8, "completion_tokens": 3},
            },
        )
    )
    _install_gateway(
        monkeypatch,
        prepared=_prepared(provider_id="openrouter"),
        client=gateway_client,
    )

    response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="openrouter"),
    )

    events = _sse_events(response)
    assert [event["type"] for event in events] == [
        "start",
        "text_start",
        "text_delta",
        "text_delta",
        "text_end",
        "done",
    ]
    assert "".join(event["delta"] for event in events if event["type"] == "text_delta") == ("Entropy increases.")
    assert events[-1]["usage"]["totalTokens"] == 11

    gateway_client.stream.side_effect = RuntimeError("upstream secret detail")
    error_response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="openrouter"),
    )

    error_events = _sse_events(error_response)
    assert error_events[-1]["type"] == "error"
    assert error_events[-1]["errorMessage"] == "An error occurred while generating the response."
    assert error_events[-1]["callId"].startswith("call_")
    assert error_events[-1]["usage"]["callId"] == error_events[-1]["callId"]
    assert "upstream secret detail" not in error_response.text

    gateway_client.stream.side_effect = RuntimeError("Error code: 400 - This model does not support image input.")
    image_error_response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="openrouter"),
    )

    image_error_events = _sse_events(image_error_response)
    assert image_error_events[-1]["type"] == "error"
    assert image_error_events[-1]["errorMessage"] == chat_routes.IMAGE_REJECTION_MESSAGE
    assert image_error_events[-1]["errorKind"] == "image_not_supported"
    assert image_error_events[-1]["callId"].startswith("call_")
    assert "does not support image input" not in image_error_response.text


def test_pi_proxy_sanitizes_non_finite_tokens_and_ignores_the_upstream_cost(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    usage_line = (
        'data: {"choices":[{"delta":{"content":"Answer","tool_calls":null},"finish_reason":"stop"}],'
        '"usage":{"prompt_tokens":NaN,"completion_tokens":Infinity,'
        '"cost":{"input":9.5,"output":8.5,"total":18.0}}}'
    )
    gateway_client = _gateway_client(lines=[usage_line, "data: [DONE]"])
    _install_gateway(monkeypatch, prepared=_prepared(), client=gateway_client)

    response = client.post("/api/chat/pi/api/stream", json=_proxy_request())

    events = _sse_events(response)
    assert events[-1]["type"] == "done"
    usage = events[-1]["usage"]
    assert usage["input"] == 0
    assert usage["output"] == 0
    assert usage["totalTokens"] == 0
    assert usage["cost"] == {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0,
        "total": 0.0,
    }


def test_pi_proxy_adapts_responses_provider_tool_calls(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    lines = [
        "data: "
        + json.dumps(
            {
                "type": "response.output_item.added",
                "item": {
                    "type": "function_call",
                    "id": "item_1",
                    "call_id": "call_1",
                    "name": "read_current_document",
                    "arguments": "",
                },
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.function_call_arguments.delta",
                "item_id": "item_1",
                "delta": '{"query":"entro',
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.function_call_arguments.delta",
                "item_id": "item_1",
                "delta": 'py"}',
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.output_item.done",
                "item": {
                    "type": "function_call",
                    "id": "item_1",
                    "call_id": "call_1",
                    "name": "read_current_document",
                    "arguments": '{"query":"entropy"}',
                },
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.completed",
                "response": {"usage": {"input_tokens": 10, "output_tokens": 4}},
            }
        ),
        "data: [DONE]",
    ]
    gateway_client = _gateway_client(lines=lines)
    prepare = _install_gateway(
        monkeypatch,
        prepared=_prepared(driver="openai_responses", provider_id="custom-responses"),
        client=gateway_client,
    )

    response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="custom-responses"),
    )

    assert response.status_code == 200
    events = _sse_events(response)
    assert [event["type"] for event in events] == [
        "start",
        "toolcall_start",
        "toolcall_delta",
        "toolcall_delta",
        "toolcall_end",
        "done",
    ]
    assert events[1]["id"] == "call_1"
    assert events[1]["toolName"] == "read_current_document"
    assert "".join(event["delta"] for event in events if event["type"] == "toolcall_delta") == '{"query":"entropy"}'
    assert events[-1]["usage"]["totalTokens"] == 14

    assert prepare.call_args.args[1:] == ("custom-responses", "test-model", Capability.CHAT)
    _, request_url = gateway_client.stream.call_args.args
    request_payload = gateway_client.stream.call_args.kwargs["json"]
    assert request_url == "https://gateway.example/v1/responses"
    assert request_payload["tools"][0]["name"] == "read_current_document"
    assert "baseUrl" not in request_payload


def test_pi_proxy_emits_arguments_when_responses_only_sends_them_on_item_done(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    lines = [
        "data: "
        + json.dumps(
            {
                "type": "response.output_item.added",
                "item": {
                    "type": "function_call",
                    "id": "item_1",
                    "call_id": "call_1",
                    "name": "read_current_document",
                    "arguments": "",
                },
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.output_item.done",
                "item": {
                    "type": "function_call",
                    "id": "item_1",
                    "call_id": "call_1",
                    "name": "read_current_document",
                    "arguments": '{"query":"OWL","sources":["markdown"]}',
                },
            }
        ),
        "data: "
        + json.dumps(
            {
                "type": "response.completed",
                "response": {"usage": {"input_tokens": 10, "output_tokens": 4}},
            }
        ),
        "data: [DONE]",
    ]
    gateway_client = _gateway_client(lines=lines)
    _install_gateway(
        monkeypatch,
        prepared=_prepared(driver="openai_responses", provider_id="custom-responses"),
        client=gateway_client,
    )

    response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="custom-responses"),
    )

    events = _sse_events(response)
    assert [event["type"] for event in events] == [
        "start",
        "toolcall_start",
        "toolcall_delta",
        "toolcall_end",
        "done",
    ]
    assert events[2]["delta"] == '{"query":"OWL","sources":["markdown"]}'


def test_pi_proxy_reports_responses_failure_as_sanitized_error(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    lines = [
        "data: "
        + json.dumps(
            {
                "type": "response.failed",
                "response": {
                    "error": {
                        "message": "upstream response secret detail",
                    }
                },
            }
        ),
        "data: [DONE]",
    ]
    gateway_client = _gateway_client(lines=lines)
    _install_gateway(
        monkeypatch,
        prepared=_prepared(driver="openai_responses", provider_id="custom-responses"),
        client=gateway_client,
    )

    response = client.post(
        "/api/chat/pi/api/stream",
        json=_proxy_request(provider="custom-responses"),
    )

    events = _sse_events(response)
    assert [event["type"] for event in events] == ["start", "error"]
    assert events[-1]["errorMessage"] == "An error occurred while generating the response."
    assert events[-1]["callId"].startswith("call_")
    assert "upstream response secret detail" not in response.text


def test_pi_proxy_rejects_images_before_upstream_for_text_only_model(
    authenticated_client_with_user,
    chat_provider,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    request = _proxy_request()
    request["model"]["id"] = "deepseek-chat"
    request["context"]["messages"] = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "Explain entropy"},
                {"type": "image", "data": "aGVsbG8=", "mimeType": "image/png"},
            ],
            "timestamp": 1,
        }
    ]
    prepare = MagicMock()
    monkeypatch.setattr(chat_routes, "prepare_chat", prepare)

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 422
    assert response.json()["detail"] == chat_routes.IMAGE_REJECTION_MESSAGE
    assert response.json()["error"] == chat_routes.IMAGE_REJECTION_MESSAGE
    prepare.assert_not_called()
    chat_provider.get_endpoint_config.assert_not_called()
    chat_provider.get_service_for_config.assert_not_called()


def _set_balance(clerk_user_id: str, balance: float) -> None:
    with Session(engine) as session:
        user = session.get(AuthUser, clerk_user_id)
        assert user is not None
        user.token_balance = balance
        session.add(user)
        session.commit()


def test_pi_proxy_refuses_a_negative_balance_before_provider_setup(
    chat_accounts,
    chat_provider,
    monkeypatch,
):
    owner, _ = chat_accounts
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    _set_balance(owner.clerk_id, -1)
    prepare = MagicMock()
    monkeypatch.setattr(chat_routes, "prepare_chat", prepare)

    response = owner.client.post("/api/chat/pi/api/stream", json=_proxy_request())

    assert response.status_code == 402
    detail = response.json()["detail"]
    assert detail["type"] == "insufficient_balance"
    assert detail["code"] == "INSUFFICIENT_TOKENS"
    assert detail["details"] == {"required": 0, "current": -1.0, "action_type": "chat"}
    prepare.assert_not_called()
    chat_provider.get_endpoint_config.assert_not_called()
    chat_provider.get_service_for_config.assert_not_called()


def test_pi_proxy_allows_a_zero_balance(chat_accounts, monkeypatch):
    owner, _ = chat_accounts
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    _set_balance(owner.clerk_id, 0)
    _install_gateway(monkeypatch, prepared=_prepared(), client=_gateway_client(lines=["data: [DONE]"]))

    response = owner.client.post("/api/chat/pi/api/stream", json=_proxy_request())

    assert response.status_code == 200, response.text


def test_pi_proxy_attributes_the_call_to_the_requested_purpose_and_plugin(
    authenticated_client_with_user,
    monkeypatch,
):
    client, _ = authenticated_client_with_user
    prepare = _install_gateway(monkeypatch, prepared=_prepared(), client=_gateway_client(lines=["data: [DONE]"]))
    request = _proxy_request()
    request["model"]["purpose"] = "vibe_study"
    request["model"]["plugin"] = "vibe-study"

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 200, response.text
    assert prepare.call_args.kwargs["attribution"] == CallAttribution("vibe_study", "vibe-study")


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("purpose", ""),
        ("purpose", "Vibe-Study"),
        ("purpose", "a" * 33),
        ("plugin", "vibe_study"),
        ("plugin", "a" * 65),
        # Ledger row types and labels of server-side features stay out of the browser's reach.
        ("purpose", "gateway_compat_reserve"),
        ("purpose", "stripe_payment"),
        ("plugin", "cheatsheet"),
    ],
)
def test_pi_proxy_rejects_malformed_attribution(authenticated_client_with_user, monkeypatch, field, value):
    client, _ = authenticated_client_with_user
    prepare = MagicMock()
    monkeypatch.setattr(chat_routes, "prepare_chat", prepare)
    request = _proxy_request()
    request["model"][field] = value

    response = client.post("/api/chat/pi/api/stream", json=request)

    assert response.status_code == 422
    prepare.assert_not_called()


def _fake_prepared_stream(monkeypatch, stream) -> None:
    service = MagicMock()
    service.prepared.stream.side_effect = stream
    service.driver = "openai_chat"
    prepared = MagicMock(driver="openai_chat", provider_id="test-endpoint")
    monkeypatch.setattr(chat_routes, "prepare_chat", MagicMock(return_value=prepared))
    monkeypatch.setattr(chat_routes, "GatewayChatService", MagicMock(return_value=service))


def test_pi_proxy_reports_the_amount_the_gateway_charged(authenticated_client_with_user, monkeypatch):
    client, _ = authenticated_client_with_user

    def stream(*_args, **_kwargs):
        yield {"type": "text", "text": "ok"}
        yield {"type": "usage", "usage": {"prompt_tokens": 3, "completion_tokens": 1, "call_id": "call_paid"}}
        yield {"type": "done", "call_id": "call_paid", "amount": 0.42}

    _fake_prepared_stream(monkeypatch, stream)

    response = client.post("/api/chat/pi/api/stream", json=_proxy_request())

    done = _sse_events(response)[-1]
    assert done["type"] == "done"
    assert done["usage"]["cost"]["total"] == 0.42


def test_pi_proxy_reports_a_balance_refusal_inside_the_stream_as_402(authenticated_client_with_user, monkeypatch):
    client, _ = authenticated_client_with_user

    def stream(*_args, **_kwargs):
        raise InsufficientBalanceError("Insufficient token balance for this request", call_id="call_refused")

    _fake_prepared_stream(monkeypatch, stream)

    response = client.post("/api/chat/pi/api/stream", json=_proxy_request())

    error = _sse_events(response)[-1]
    assert error["type"] == "error"
    assert error["errorMessage"] == "402 Insufficient token balance for this request"
    assert error["callId"] == "call_refused"


def _image_tool_context():
    from app.chat.pi_agent.schemas import PiProxyContext

    return PiProxyContext.model_validate(
        {
            "systemPrompt": "Use original pages.",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "Explain the figure on page 3"}]},
                {
                    "role": "assistant",
                    "content": [
                        {"type": "toolCall", "id": "call_1", "name": "get_page_image", "arguments": {}},
                        {"type": "toolCall", "id": "call_2", "name": "get_page_text", "arguments": {}},
                    ],
                },
                {
                    "role": "toolResult",
                    "toolCallId": "call_1",
                    "toolName": "get_page_image",
                    "content": [
                        {"type": "text", "text": "[p.3] image attached"},
                        {"type": "image", "data": "QUJD", "mimeType": "image/jpeg"},
                    ],
                },
                {
                    "role": "toolResult",
                    "toolCallId": "call_2",
                    "toolName": "get_page_text",
                    "content": [{"type": "text", "text": "[p.3] birth-death diagram"}],
                },
            ],
        }
    )


def test_pi_proxy_forwards_tool_result_images_after_tool_messages():
    from app.chat.pi_agent.provider_proxy import _chat_messages
    from app.gateway.protocols import _responses_input

    messages = _chat_messages(_image_tool_context())

    assert [message["role"] for message in messages] == ["system", "user", "assistant", "tool", "tool", "user"]
    assert messages[3]["content"] == "[p.3] image attached"
    image_message = messages[-1]["content"]
    assert image_message[0]["type"] == "text"
    assert image_message[1] == {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,QUJD"}}

    instructions, responses_input = _responses_input(messages)
    assert instructions.startswith("Use original pages.")
    assert responses_input[-1]["role"] == "user"
    assert {"type": "input_image", "image_url": "data:image/jpeg;base64,QUJD"} in responses_input[-1]["content"]


def test_pi_chat_route_uses_the_selected_endpoint_credentials(authenticated_client_with_user, monkeypatch):
    config = EndpointRuntimeConfig(
        endpoint_id="custom",
        display_name="Custom",
        driver="openai_chat",
        base_url="https://selected.example/v1",
        models_url="",
        api_key="selected-test-key",
        default_model="gpt-6-luna",
        model_ids=["gpt-6-luna"],
        is_active=True,
    )
    monkeypatch.setattr(gateway_endpoints, "get_endpoint_config", lambda *_: config)
    client, _username = authenticated_client_with_user
    payload = _proxy_request(provider=config.endpoint_id)
    payload["model"]["id"] = "gpt-6-luna"
    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [{"delta": {"content": "ok", "tool_calls": None}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        ),
    )
    with patch.object(gateway_protocols, "new_client", return_value=gateway_client):
        response = client.post("/api/chat/pi/api/stream", json=payload)
    assert response.status_code == 200, response.text
    _, url = gateway_client.stream.call_args.args
    request_headers = gateway_client.stream.call_args.kwargs["headers"]
    assert url == "https://selected.example/v1/chat/completions"
    assert request_headers["Authorization"] == "Bearer selected-test-key"


def test_pi_stream_names_permission_and_unconfigured_rejections_in_the_error_field(
    unified_authenticated_client, monkeypatch, configured_platform_provider
):
    """403 and 503 follow the 404 rule: the pi proxy reads only the error field, so both
    rejections carry one."""
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    request = _proxy_request(provider="builtin")
    request["model"]["id"] = "model-the-admin-never-listed"

    forbidden = unified_authenticated_client.post("/api/chat/pi/api/stream", json=request)
    assert forbidden.status_code == 403
    assert forbidden.json()["error"].startswith("403 ")

    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        if row is not None:
            session.delete(row)
            session.commit()

    unconfigured = unified_authenticated_client.post("/api/chat/pi/api/stream", json=request)
    assert unconfigured.status_code == 503
    assert unconfigured.json()["error"].startswith("503 ")
    assert "not configured" in unconfigured.json()["error"]


def test_hosted_edition_gates_the_pi_chat_path_before_any_transport_or_usage(
    unified_authenticated_client, monkeypatch, configured_platform_provider
):
    """The hosted edition gates the pi chat path at one seam: an unauthenticated
    request, a model outside the administrator's list and a blank model are all
    refused before the transport factory runs or usage is recorded; a listed
    model rides the platform credential and records exactly one chat call."""
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    from fastapi.testclient import TestClient

    from app.main import app

    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda *_args, **_kwargs: None)

    # unified_authenticated_client sets its cookie on the shared client, so an
    # anonymous caller needs a fresh TestClient.
    anonymous_client = TestClient(app)

    def _payload(model: str) -> dict:
        payload = _proxy_request(provider="builtin")
        payload["model"]["id"] = model
        return payload

    gateway_client = _gateway_client(
        lines=_openai_sse(
            {
                "choices": [{"delta": {"content": "ok", "tool_calls": None}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        )
    )

    def _usage_call_ids() -> set[str]:
        with Session(engine) as session:
            events = session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == UNIFIED_TEST_USER_CLERK_ID))
            return {event.call_id for event in events}

    before = _usage_call_ids()
    with patch.object(gateway_protocols, "new_client", return_value=gateway_client):
        anonymous = anonymous_client.post("/api/chat/pi/api/stream", json=_payload("gpt-4o-mini"))
        assert anonymous.status_code == 401

        outside = unified_authenticated_client.post(
            "/api/chat/pi/api/stream", json=_payload("model-the-admin-never-listed")
        )
        assert outside.status_code == 403

        blank = unified_authenticated_client.post("/api/chat/pi/api/stream", json=_payload(""))
        assert blank.status_code == 422

        gateway_client.post.assert_not_called()
        gateway_client.stream.assert_not_called()
        assert _usage_call_ids() == before

        allowed = unified_authenticated_client.post("/api/chat/pi/api/stream", json=_payload("gpt-4o-mini"))
        assert allowed.status_code == 200, allowed.text
        new_call_ids = _usage_call_ids() - before
        assert len(new_call_ids) == 1
        with Session(engine) as session:
            event = session.get(UsageEvent, new_call_ids.pop())
        # A text question to an image-capable model is a chat call made by pi on the platform Endpoint.
        assert (event.purpose, event.provider, event.endpoint, event.capability) == ("chat", "pi", "builtin", "chat")
        _, url = gateway_client.stream.call_args.args
        request_headers = gateway_client.stream.call_args.kwargs["headers"]
        assert url == "https://platform.example/v1/chat/completions"
        assert request_headers["Authorization"] == "Bearer hosted-test-key"
