"""PaperReader MinerU parse client facade over the model gateway.

The gateway owns account authorization, endpoint resolution, call_id logging and
the MinerU batch HTTP protocol. PaperReader supplies the account identity and
uses the returned layout and Markdown.
"""

from __future__ import annotations

from collections.abc import Callable

from app.gateway.billing import CallAttribution
from app.gateway.core import mineru_batch_parse_pdf
from app.gateway.mineru_batch import (
    MinerUError,
    MinerUNotConfiguredError,
    MinerUParseFailedError,
    MinerUParseResult,
    MinerUPollTimeoutError,
    MinerURequestError,
    MinerUResultError,
    extract_mineru_zip_result,
    normalize_mineru_data_id,
)

from .mineru_settings import resolve_mineru_token

__all__ = [
    "MinerUClient",
    "MinerUError",
    "MinerUNotConfiguredError",
    "MinerUParseFailedError",
    "MinerUParseResult",
    "MinerUPollTimeoutError",
    "MinerURequestError",
    "MinerUResultError",
    "extract_mineru_zip_result",
    "normalize_mineru_data_id",
    "resolve_mineru_token",
]


class MinerUClient:
    """Account-bound MinerU parse client; every flow runs through the gateway."""

    def __init__(self, clerk_user_id: str, *, username: str | None = None) -> None:
        self.clerk_user_id = clerk_user_id
        self.username = username

    def parse_pdf(
        self,
        pdf_data: bytes,
        pdf_file_name: str,
        *,
        attribution: CallAttribution,
        data_id: str | None = None,
        on_uploaded: Callable[[], None] | None = None,
    ) -> MinerUParseResult:
        return mineru_batch_parse_pdf(
            self.clerk_user_id,
            pdf_data,
            pdf_file_name,
            attribution=attribution,
            username=self.username,
            data_id=data_id,
            on_uploaded=on_uploaded,
        )
