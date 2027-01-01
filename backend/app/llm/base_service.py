"""
LLM service base class and effort helpers.

Provides:
- Abstract base class for chat-completion services
- Reasoning effort selection per model family
- Image encoding utilities for vision models
"""

import base64
import os
from abc import ABC, abstractmethod
from collections.abc import Generator, Iterable
from typing import Any

from app.chat.schemas import Message
from app.shared.logger import get_logger

logger = get_logger(__name__)


# =============================================================================
# Image Utilities
# =============================================================================

# Supported image extensions and their MIME types
_IMAGE_MIME_TYPES = {
    "jpg": "jpeg",
    "jpeg": "jpeg",
    "png": "png",
    "webp": "webp",
}


def get_image_mime_type(file_path: str) -> str:
    """
    Get MIME type for an image file based on extension.

    Returns:
        MIME type string (jpeg, png, or webp). Defaults to png for unknown types.
    """
    ext = os.path.splitext(file_path)[1].lower().lstrip(".")
    return _IMAGE_MIME_TYPES.get(ext, "png")


def encode_image_to_base64(file_path: str) -> str:
    """
    Encode an image file to base64 data URL.

    Downloads the file from S3 if not present locally via UniversalFileHandler.

    Args:
        file_path: Path to the image file

    Returns:
        Base64 data URL string

    Raises:
        FileNotFoundError: the image is confirmed absent.
        StorageReadError: the image could not be read.
    """
    from app.shared.path_helper import StorageReadError, UniversalFileHandler

    if not UniversalFileHandler.ensure_file(file_path, strict=True):
        raise FileNotFoundError("Image file not found")

    try:
        with open(file_path, "rb") as f:  # local-ok: file guaranteed present by ensure_file above
            img_b64 = base64.b64encode(f.read()).decode("utf-8")
    except OSError as exc:
        raise StorageReadError(f"Could not read {os.path.basename(file_path)}; try again later") from exc

    mime = get_image_mime_type(file_path)
    return f"data:image/{mime};base64,{img_b64}"


# =============================================================================
# Base GPT Service Class
# =============================================================================


class BaseGPTService(ABC):
    """
    Abstract base class for chat-completion service providers.

    Subclasses must implement generate_response.
    Provides shared implementations for message formatting and image handling.
    """

    def _format_messages(
        self,
        messages: Iterable[Message | dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """
        Format messages for chat-completion API calls.

        Handles both Message objects and dict-like messages.
        """
        formatted: list[dict[str, Any]] = []
        for message in messages:
            if isinstance(message, Message):
                formatted.append(
                    {
                        "role": message.role.value,
                        "content": message.content,
                    }
                )
            else:
                role = message.get("role")
                content = message.get("content")
                if role and content is not None:
                    formatted.append({"role": role, "content": content})
        return formatted

    @staticmethod
    def create_messages(
        picture_files: list[str] | None = None,
        prompt: str = "",
    ) -> list[dict[str, Any]]:
        """
        Create messages with text and optional images for vision models.

        Args:
            picture_files: List of image file paths to include
            prompt: Text prompt

        Returns:
            List of message dicts with encoded images
        """
        content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]

        if picture_files:
            for img_path in picture_files:
                # Every requested image is attached: a call that lost one would be paid for and wrong.
                content.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": encode_image_to_base64(img_path), "detail": "auto"},
                    }
                )

        return [{"role": "user", "content": content}]

    @abstractmethod
    def generate_response(
        self,
        messages: list[Message | dict[str, Any]],
        model: str,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        timeout: float | None = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Generate AI response and return as dict."""
        pass

    def generate_response_stream(
        self,
        messages: list[Message | dict[str, Any]],
        model: str,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        timeout: float | None = None,
        **kwargs: Any,
    ) -> Generator[str, None, None]:
        """
        Generate AI response as a stream of content chunks.

        Default implementation falls back to non-streaming response.
        Subclasses should override for true streaming support.
        """
        logger.warning(
            f"{self.__class__.__name__}.generate_response_stream: "
            "Using non-streaming fallback. Override for true streaming."
        )
        response = self.generate_response(messages, model, max_tokens, temperature, timeout=timeout, **kwargs)
        if "choices" in response and response["choices"]:
            content = response["choices"][0].get("message", {}).get("content", "")
            if content:
                yield content


def reasoning_effort_for(model: str, effort: str | None) -> str | None:
    """The ``reasoning_effort`` a request to ``model`` carries: ``effort`` for claude-* models, else None.

    Effort vocabularies differ per model family (DeepSeek V4.1 rejects "medium" with HTTP 400),
    so only Claude models, whose levels the pipelines use, receive one.
    """
    return effort if effort and model.startswith("claude") else None
