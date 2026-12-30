import pytest

from app.llm.reply import MODEL_ERROR, NO_REPLY, REFUSED, TRUNCATED, reply_problem


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "hi"}}]},
            None,
            id="finished reply",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": {"content": ""}}]},
            None,
            id="empty body is the caller's decision",
        ),
        pytest.param(
            {"error": None, "choices": [{"finish_reason": "stop", "message": {"content": "hi"}}]},
            None,
            id="null top-level error",
        ),
        pytest.param({"error": {"message": "bad request"}}, MODEL_ERROR, id="top-level error"),
        pytest.param({"error": {}}, MODEL_ERROR, id="empty top-level error object"),
        pytest.param({}, NO_REPLY, id="missing choices"),
        pytest.param({"choices": []}, NO_REPLY, id="empty choices"),
        pytest.param({"choices": "oops"}, NO_REPLY, id="choices not a list"),
        pytest.param({"choices": ["oops"]}, NO_REPLY, id="first choice not a dict"),
        pytest.param(
            {"choices": [{"error": {"message": "boom"}, "message": {"content": "hi"}}]},
            MODEL_ERROR,
            id="choice error",
        ),
        pytest.param(
            {"choices": [{"error": {}, "message": {"content": "hi"}}]},
            MODEL_ERROR,
            id="empty choice error object",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "error", "message": {"content": "hi"}}]},
            MODEL_ERROR,
            id="finish reason error",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "length", "message": {"content": "par"}}]},
            TRUNCATED,
            id="finish reason length",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "max_tokens", "message": {"content": "par"}}]},
            TRUNCATED,
            id="finish reason max_tokens",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "length", "message": {"refusal": "no"}}]},
            TRUNCATED,
            id="length checked before refusal",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "refusal", "message": {"content": ""}}]},
            REFUSED,
            id="finish reason refusal",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "content_filter", "message": {"content": ""}}]},
            REFUSED,
            id="finish reason content_filter",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": {"content": "", "refusal": "no"}}]},
            REFUSED,
            id="message refusal",
        ),
        pytest.param(
            {"choices": [{"finish_reason": None, "message": {"refusal": "no"}}]},
            REFUSED,
            id="message refusal without finish reason",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": {"content": "hi", "refusal": ""}}]},
            None,
            id="empty message refusal",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop"}]},
            NO_REPLY,
            id="missing message",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": "text"}]},
            NO_REPLY,
            id="message not a dict",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "stop", "message": None}]},
            NO_REPLY,
            id="null message",
        ),
    ],
)
def test_reply_problem(response, expected):
    assert reply_problem(response) == expected
