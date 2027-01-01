"""Self-hosted and hosted turn failures keep the right reason and reporting level."""

import pytest

from app.agent_sessions.kinds import TurnRejected, provider_rejection
from app.core.config import settings
from app.gateway.errors import (
    AgentProviderError,
    CapabilityMismatchError,
    EndpointNotConfiguredError,
    GatewayRequestError,
    InsufficientBalanceError,
    SttNotReadyError,
    UpstreamError,
    UpstreamStreamError,
    UpstreamTimeoutError,
)
from app.llm.endpoint_config_service import DispatchSelectionError, EndpointNotFoundError


@pytest.mark.parametrize(
    "error",
    [
        UpstreamError("Upstream returned HTTP 503", upstream_status=503, detail="secret upstream body"),
        UpstreamTimeoutError("Upstream request timed out"),
        UpstreamStreamError("Upstream stream failed"),
    ],
)
def test_self_hosted_upstream_failures_use_the_safe_message_as_a_server_error(
    monkeypatch, error
):
    monkeypatch.setattr(settings, "APP_MODE", "local")

    rejected = provider_rejection(error)

    assert isinstance(rejected, TurnRejected)
    assert rejected.message == error.message
    assert "secret upstream body" not in rejected.message
    assert rejected.client_error is False


@pytest.mark.parametrize(
    "error",
    [
        EndpointNotConfiguredError("Lab is not configured. Add its API key in Settings → Models."),
        SttNotReadyError(
            "Transcription is not set up. Choose a connection and model in Settings → Models → Transcription."
        ),
        GatewayRequestError("Model is required for a model gateway call"),
        CapabilityMismatchError("Request contains images and requires capability 'vision'"),
        DispatchSelectionError("model_unavailable", "endpoint-b", "removed"),
        EndpointNotFoundError("Unknown endpoint: lab"),
    ],
)
def test_self_hosted_configuration_failures_explain_the_fix(monkeypatch, error):
    monkeypatch.setattr(settings, "APP_MODE", "local")

    rejected = provider_rejection(error)

    assert isinstance(rejected, TurnRejected)
    assert rejected.message == str(error)
    assert rejected.client_error is True


def test_existing_rejections_keep_their_behavior_in_both_editions(monkeypatch):
    for mode in ("local", "clerk"):
        monkeypatch.setattr(settings, "APP_MODE", mode)
        upstream = UpstreamError(
            "The model service rejected the API key (HTTP 401).", upstream_error_kind="invalid_key"
        )
        rejected = provider_rejection(upstream)
        assert rejected is not None and rejected.message == upstream.message
        balance = InsufficientBalanceError("Insufficient token balance for this request")
        rejected = provider_rejection(balance)
        assert rejected is not None and rejected.error_kind == "insufficient_tokens"
        agent = AgentProviderError("not_signed_in", "Claude Code is not signed in.", provider="claude")
        rejected = provider_rejection(agent)
        assert rejected is not None and rejected.message == "Claude Code is not signed in."


def test_hosted_edition_hides_gateway_details(monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    for error in (
        UpstreamError("Upstream returned HTTP 503", upstream_status=503, detail="secret upstream body"),
        EndpointNotConfiguredError("Lab is not configured. Add its API key in Settings → Models."),
        DispatchSelectionError("model_unavailable", "builtin", "removed"),
        EndpointNotFoundError("Unknown endpoint: lab"),
    ):
        assert provider_rejection(error) is None
