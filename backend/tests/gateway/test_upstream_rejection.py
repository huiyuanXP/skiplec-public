"""Local-mode wording for upstream account rejections."""

from __future__ import annotations

import httpx
import pytest

from app.core.config import settings
from app.gateway import protocols
from app.gateway.errors import UpstreamError

pytestmark = pytest.mark.usefixtures("self_hosted_edition")

QUOTA = "The model service has no remaining credit (HTTP {status}). Top up with the provider, then try again."
INVALID_KEY = "The model service rejected the API key (HTTP {status}). Update the key in Settings → Models, then try again."
FORBIDDEN = "The model service refused access (HTTP 403). Check that this API key may use the selected model, then try again."
RATE_LIMITED = "The model service is limiting requests (HTTP 429). Wait a while, then try again."


def _raise(status: int, detail: str, **error_fields: str) -> UpstreamError:
    with pytest.raises(UpstreamError) as error:
        protocols._raise_for_status(
            httpx.Response(status, json={"error": {"message": detail, **error_fields}}, request=httpx.Request("POST", "https://api.example.test/v1")),
            "call_1",
        )
    return error.value


@pytest.mark.parametrize(
    ("status", "detail", "kind", "message"),
    [
        (401, "Incorrect API key provided: sk-live-secret", "invalid_key", INVALID_KEY.format(status=401)),
        (402, "Payment required", "quota_exhausted", QUOTA.format(status=402)),
        (429, "You exceeded your current quota", "quota_exhausted", QUOTA.format(status=429)),
        (429, "Rate limit reached", "rate_limited", RATE_LIMITED),
        (403, "This model is not available for your account", "forbidden", FORBIDDEN),
    ],
)
def test_upstream_account_rejection_explains_the_reason(status, detail, kind, message):
    error = _raise(status, detail)

    assert error.upstream_error_kind == kind
    assert error.message == message
    assert "sk-live-secret" not in error.message


@pytest.mark.parametrize("field", ["code", "type"])
def test_quota_named_only_by_the_error_code_is_not_called_rate_limiting(field):
    error = _raise(429, "Please check your plan", **{field: "insufficient_quota"})

    assert error.message == QUOTA.format(status=429)


def test_hosted_mode_keeps_the_generic_upstream_message(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")

    error = _raise(401, "Incorrect API key provided: sk-live-secret")

    assert error.upstream_error_kind is None
    assert error.message == "Upstream returned HTTP 401"
