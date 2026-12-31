"""Gateway errors and their HTTP status mapping."""

from __future__ import annotations

from typing import Any

from app.core.config import settings


class GatewayError(Exception):
    """Base failure raised by the model gateway."""

    status_code = 502
    code = "gateway_error"
    # False when the connection failed, so nothing reached the upstream.
    reached_upstream = True

    def __init__(self, message: str, *, call_id: str | None = None, status_code: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.call_id = call_id
        if status_code is not None:
            self.status_code = status_code

    @property
    def resend_is_safe(self) -> bool:
        """Whether sending the same request again cannot pay twice."""
        return not self.reached_upstream

    def to_payload(self) -> dict[str, Any]:
        error: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.call_id:
            error["call_id"] = self.call_id
        return {"error": error}


class GatewayAuthError(GatewayError):
    status_code = 401
    code = "unauthorized"


class GatewayRequestError(GatewayError):
    status_code = 400
    code = "invalid_request"


class CapabilityMismatchError(GatewayError):
    status_code = 400
    code = "capability_mismatch"


class EndpointNotConfiguredError(GatewayError, ValueError):
    status_code = 503
    code = "endpoint_not_configured"


class SttNotReadyError(EndpointNotConfiguredError):
    """Speech-to-text cannot run until the user finishes its settings."""

    code = "stt_not_ready"

    def __init__(self, message: str, *, reason: str = "not_configured", status_code: int | None = None) -> None:
        super().__init__(message, status_code=status_code)
        self.reason = reason


class ProviderUnavailableError(GatewayError):
    status_code = 503
    code = "provider_unavailable"


class GatewayNotFoundError(GatewayError):
    status_code = 404
    code = "provider_not_found"


class BillingBlockedError(GatewayError):
    """The gateway cannot charge this account, so no further model call may run.

    Loops and fallbacks let it through instead of treating it as one failed call.
    """


class InsufficientBalanceError(BillingBlockedError):
    """The account's token balance does not cover one gateway-compatible request."""

    status_code = 402
    code = "insufficient_balance"


class ModelNotPricedError(GatewayError):
    """The platform Endpoint has no price for the requested model."""

    status_code = 400
    code = "model_not_priced"


class GatewayBillingError(BillingBlockedError):
    """The gateway call succeeded upstream but its token settlement failed."""

    status_code = 502
    code = "billing_error"


def classify_upstream_error(detail: str | None) -> str | None:
    """Turn an internal upstream error detail into a safe classification code."""
    if not detail:
        return None
    from app.chat.attachments import is_image_rejection_error

    if is_image_rejection_error(detail):
        return "image_not_supported"
    return None


class UpstreamError(GatewayError):
    status_code = 502
    code = "upstream_error"

    def __init__(
        self,
        message: str,
        *,
        upstream_status: int | None = None,
        call_id: str | None = None,
        retry_after: float | None = None,
        upstream_error_kind: str | None = None,
        detail: str | None = None,
        usage: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, call_id=call_id)
        self.upstream_status = upstream_status
        self.retry_after = retry_after
        self.upstream_error_kind = upstream_error_kind
        self.detail = detail
        # Usage the upstream reported before failing.
        self.usage = usage

    @property
    def resend_is_safe(self) -> bool:
        # A proxy 504/524 means the upstream may have finished generating.
        return not self.reached_upstream or (
            self.upstream_status is not None and self.upstream_status not in {504, 524}
        )


REJECTION_KINDS = frozenset({"quota_exhausted", "invalid_key", "forbidden", "rate_limited"})

_QUOTA_DETAILS = (
    "insufficient_quota",
    "insufficient balance",
    "credit balance",
    "exceeded your current quota",
    "billing_hard_limit",
    "quota exhausted",
)
_INVALID_KEY_DETAILS = (
    "invalid api key",
    "incorrect api key",
    "api key not valid",
    "invalid_api_key",
    "authentication_error",
)


def upstream_rejection(status: int, detail: str | None) -> tuple[str, str] | None:
    """(kind, message) when the provider refused the account rather than failing this one call."""
    if not settings.is_local_mode:
        return None
    text = (detail or "").lower()
    if status == 402 or (status in (400, 403, 429) and any(phrase in text for phrase in _QUOTA_DETAILS)):
        return (
            "quota_exhausted",
            f"The model service has no remaining credit (HTTP {status}). "
            "Top up with the provider, then try again.",
        )
    if status == 401 or (status in (400, 403) and any(phrase in text for phrase in _INVALID_KEY_DETAILS)):
        return (
            "invalid_key",
            f"The model service rejected the API key (HTTP {status}). "
            "Update the key in Settings → Models, then try again.",
        )
    if status == 403:
        return (
            "forbidden",
            "The model service refused access (HTTP 403). "
            "Check that this API key may use the selected model, then try again.",
        )
    if status == 429:
        return (
            "rate_limited",
            "The model service is limiting requests (HTTP 429). Wait a while, then try again.",
        )
    return None


def find_upstream_rejection(error: BaseException | None) -> UpstreamError | None:
    """The upstream rejection carried by ``error`` or one of its causes."""
    seen: set[int] = set()
    current = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, UpstreamError) and current.upstream_error_kind in REJECTION_KINDS:
            return current
        current = current.__cause__ or current.__context__
    return None


class UpstreamTimeoutError(GatewayError):
    status_code = 504
    code = "upstream_timeout"


class AgentProviderError(GatewayError):
    """An external Agent Provider call failed; ``code`` names the cause."""

    # The daemon run whose connection dropped with an unknown result; a resend
    # of the same request fetches that run's result by this id.
    run_id: str | None = None
    # The other side answered by refusing this request, so it never executed.
    _REFUSED_CODES = frozenset({"rate_limited", "provider_rate_limited"})
    _STATUS_CODES = {
        "provider_unavailable": 503,
        "not_installed": 503,
        "not_signed_in": 503,
        "sandbox_unavailable": 503,
        "checking": 503,
        "probe_failed": 503,
        "protocol_version_mismatch": 503,
        "unauthorized": 503,
        "concurrency_limit": 503,
        "provider_auth_error": 502,
        "provider_error": 502,
        "provider_permission_denied": 502,
        "provider_rate_limited": 429,
        "provider_quota_exhausted": 429,
        "rate_limited": 429,
        "timeout": 504,
        "cancelled": 499,
        "provider_disabled": 422,
        "provider_unknown": 422,
        "model_unavailable": 422,
        "capability_unsupported": 422,
    }
    # Codes where the request never reached the Provider itself.
    _UNREACHED_CODES = frozenset(
        {
            "provider_unavailable",
            "not_installed",
            "not_signed_in",
            "sandbox_unavailable",
            "checking",
            "probe_failed",
            "unauthorized",
            "model_unavailable",
            "provider_disabled",
            "provider_unknown",
            "capability_unsupported",
            "protocol_version_mismatch",
            "concurrency_limit",
        }
    )

    def __init__(
        self,
        code: str,
        message: str,
        *,
        provider: str | None = None,
        http_status: int | None = None,
        retryable: bool = False,
        call_id: str | None = None,
    ) -> None:
        super().__init__(message, call_id=call_id, status_code=self._STATUS_CODES.get(code, 502))
        self.code = code
        self.provider = provider
        self.http_status = http_status
        self.retryable = retryable
        self.reached_upstream = code not in self._UNREACHED_CODES

    @property
    def resend_is_safe(self) -> bool:
        return not self.reached_upstream or self.code in self._REFUSED_CODES


class UpstreamStreamError(GatewayError):
    status_code = 502
    code = "upstream_stream_interrupted"


class GatewayStreamInterruptedError(UpstreamStreamError):
    """The upstream stream ended before a terminal event."""
