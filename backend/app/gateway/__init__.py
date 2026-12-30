"""Skiplec model gateway: the single authorized path to model and parsing Endpoints."""

from .agent_server import agent_env
from .billing import CallAttribution
from .capabilities import Capability
from .catalog import list_models, test_connection
from .core import (
    PreparedChat,
    complete_chat,
    mineru_batch_parse_pdf,
    prepare_chat,
    prepare_chat_from_config,
    stream_chat,
    transcribe_audio,
)
from .errors import (
    CapabilityMismatchError,
    EndpointNotConfiguredError,
    GatewayAuthError,
    GatewayError,
    GatewayNotFoundError,
    GatewayRequestError,
    GatewayStreamInterruptedError,
    UpstreamError,
    UpstreamStreamError,
    UpstreamTimeoutError,
)
from .service import GatewayChatService, get_chat_service, get_chat_service_for_config

__all__ = [
    "CallAttribution",
    "Capability",
    "CapabilityMismatchError",
    "EndpointNotConfiguredError",
    "GatewayAuthError",
    "GatewayChatService",
    "GatewayError",
    "GatewayNotFoundError",
    "GatewayRequestError",
    "GatewayStreamInterruptedError",
    "PreparedChat",
    "UpstreamError",
    "UpstreamStreamError",
    "UpstreamTimeoutError",
    "agent_env",
    "complete_chat",
    "get_chat_service",
    "get_chat_service_for_config",
    "list_models",
    "mineru_batch_parse_pdf",
    "prepare_chat",
    "prepare_chat_from_config",
    "stream_chat",
    "test_connection",
    "transcribe_audio",
]
