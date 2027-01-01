"""Model capability labels and their enforcement."""

from __future__ import annotations

from enum import StrEnum

from .errors import CapabilityMismatchError, GatewayRequestError


class Capability(StrEnum):
    CHAT = "chat"
    VISION = "vision"
    TOOLS = "tools"
    SESSION = "session"
    STT = "stt"
    DOCUMENT_PARSE = "document_parse"


CHAT_DRIVERS = frozenset({"openai_chat", "openai_responses"})
AGENT_PROTOCOL = "agent_daemon"
AUDIO_PROTOCOLS = frozenset({"openai_audio", "mistral_audio"})
MINERU_BATCH_PROTOCOL = "mineru_batch"
IMAGE_PART_TYPES = frozenset({"image_url", "input_image", "image"})


def require_chat_driver(driver: str) -> None:
    if driver not in CHAT_DRIVERS:
        raise GatewayRequestError(f"Unsupported endpoint driver: {driver}")


def model_accepts_images(model_id: str) -> bool:
    """Whether the model id accepts image content parts; unknown models default to accepting images."""
    from app.chat.attachments import model_accepts_images as accepts_images

    return accepts_images(model_id)


def capabilities_for_endpoint(*, protocol: str, driver: str, model: str) -> frozenset[Capability]:
    if protocol in CHAT_DRIVERS or driver in CHAT_DRIVERS:
        caps = {Capability.CHAT}
        if model_accepts_images(model):
            caps.add(Capability.VISION)
        return frozenset(caps)
    if protocol in AUDIO_PROTOCOLS:
        return frozenset({Capability.STT})
    if protocol == MINERU_BATCH_PROTOCOL or driver == MINERU_BATCH_PROTOCOL:
        return frozenset({Capability.DOCUMENT_PARSE})
    return frozenset()


def require_capability(
    capability: Capability,
    *,
    protocol: str,
    driver: str,
    model: str,
    provider_id: str,
) -> None:
    available = capabilities_for_endpoint(protocol=protocol, driver=driver, model=model)
    if capability not in available:
        allowed = ", ".join(sorted(item.value for item in available)) or "none"
        raise CapabilityMismatchError(
            f"Endpoint provider={provider_id!r} model={model!r} does not support capability "
            f"{capability.value!r} (available: {allowed})"
        )


def messages_capability(messages: list[dict]) -> Capability:
    """`vision` when any message carries an image, else `chat`."""
    for message in messages:
        content = message.get("content")
        if isinstance(content, list) and any(
            isinstance(part, dict) and part.get("type") in IMAGE_PART_TYPES for part in content
        ):
            return Capability.VISION
    return Capability.CHAT


def require_messages_capability(capability: Capability, messages: list[dict]) -> None:
    """An image-bearing request must declare the vision capability."""
    if messages_capability(messages) == Capability.VISION and capability != Capability.VISION:
        raise CapabilityMismatchError(
            "Request contains images and requires capability 'vision'"
        )
