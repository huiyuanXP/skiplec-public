"""MinerU batch protocol client called by the gateway after authorization.

The flow follows MinerU's official v4 file-upload API:
request upload URLs, PUT the PDF bytes, poll the batch result, then download and
read the result ZIP. Upload, polling and download share one total deadline, each
HTTP request uses the remaining time up to its own timeout, and polling and
download retries use capped exponential backoff until that deadline.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import time
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import urlparse

import httpx

from app.core.config import settings
from app.shared.logger import get_logger

logger = get_logger(__name__)

DEFAULT_BASE_URL = "https://mineru.net/api/v4"
MAX_LAYOUT_ENTRY_BYTES = 256 * 1024 * 1024
MAX_ARCHIVE_ENTRY_BYTES = 64 * 1024 * 1024
MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
_MAX_ERROR_BODY_BYTES = 64 * 1024
_LAYOUT_STATES = {"done"}
_DATA_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")


class MinerUError(RuntimeError):
    """Base error for MinerU parse failures."""


class MinerUNotConfiguredError(MinerUError):
    """Raised when no MinerU API token is configured."""

    def __init__(self) -> None:
        super().__init__("MinerU 未配置")


class MinerURequestError(MinerUError):
    """Raised when MinerU rejects a request or returns an unusable response."""


class MinerUPollTimeoutError(MinerURequestError):
    """Raised when the MinerU parse flow exceeds its total deadline."""


class _MinerUTransportError(MinerURequestError):
    """A network-level failure that polling and downloads retry until their deadline."""


class _MinerURetryableStatusError(RuntimeError):
    """A 429/5xx response that polling and downloads retry until their deadline."""


class MinerUParseFailedError(MinerUError):
    """Raised when MinerU reports that a file failed to parse."""


class MinerUResultError(MinerUError):
    """Raised when the result archive is missing or not a valid MinerU result."""


@dataclass(frozen=True)
class MinerUParseResult:
    layout_json: bytes
    markdown: str | None
    layout_file_name: str
    markdown_file_name: str | None
    pages: int


def normalize_mineru_data_id(value: str | None) -> str | None:
    """MinerU accepts `[A-Za-z0-9_.-]{1,128}` only; hash any other caller value."""
    if not value:
        return None
    if _DATA_ID_PATTERN.fullmatch(value):
        return value
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:32]
    return f"paper-{digest}"


def _error_message_from_payload(payload: Any, status_code: int) -> str:
    if isinstance(payload, dict):
        message = payload.get("msg") or payload.get("message")
        if isinstance(message, str) and message.strip():
            return message.strip()[:300]
    return f"HTTP {status_code}"


def _error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except (ValueError, json.JSONDecodeError):
        return f"HTTP {response.status_code}"
    return _error_message_from_payload(payload, response.status_code)


def _error_message_from_body(body: bytes, status_code: int) -> str:
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, json.JSONDecodeError):
        return f"HTTP {status_code}"
    return _error_message_from_payload(payload, status_code)


def _check_response(response: httpx.Response, *, action: str) -> dict[str, Any]:
    if response.status_code < 200 or response.status_code >= 300:
        raise MinerURequestError(f"{action} failed: {_error_message(response)}")
    try:
        payload = response.json()
    except (ValueError, json.JSONDecodeError) as exc:
        raise MinerURequestError(f"{action} returned invalid JSON") from exc
    if not isinstance(payload, dict):
        raise MinerURequestError(f"{action} returned an invalid response")
    code = payload.get("code")
    if code not in (0, "0", None):
        message = payload.get("msg") or payload.get("message") or f"code {code}"
        raise MinerURequestError(f"{action} failed: {str(message)[:300]}")
    return payload


def _layout_json_priority(info: zipfile.ZipInfo) -> int:
    """Layout candidates rank before content lists; `layout.json` wins over middle JSON."""
    name = PurePosixPath(info.filename).name.lower()
    if name == "layout.json":
        return 0
    if name == "middle.json" or name.endswith("_middle.json"):
        return 1
    return 2


def _is_layout_json_entry(info: zipfile.ZipInfo) -> bool:
    """Only MinerU layout/middle JSON entries may reach the larger per-entry limit."""
    return _layout_json_priority(info) < 2


def extract_mineru_zip_result(zip_bytes: bytes) -> MinerUParseResult:
    """Read the layout JSON and optional Markdown from a MinerU result ZIP."""
    try:
        archive = zipfile.ZipFile(io.BytesIO(zip_bytes))
    except (zipfile.BadZipFile, OSError) as exc:
        raise MinerUResultError("MinerU result archive is invalid") from exc

    with archive:
        entries = [
            info
            for info in archive.infolist()
            if not info.is_dir() and not PurePosixPath(info.filename).is_absolute()
        ]
        if sum(max(0, info.file_size) for info in entries) > MAX_ARCHIVE_UNCOMPRESSED_BYTES:
            raise MinerUResultError("MinerU result archive is too large")
        json_entries = [info for info in entries if info.filename.lower().endswith(".json")]
        ordered_json = sorted(json_entries, key=lambda info: (_layout_json_priority(info), info.filename))
        layout_raw: bytes | None = None
        layout_name = ""
        pages = 0
        for info in ordered_json:
            entry_limit = MAX_LAYOUT_ENTRY_BYTES if _is_layout_json_entry(info) else MAX_ARCHIVE_ENTRY_BYTES
            if info.file_size > entry_limit:
                continue
            try:
                raw = archive.read(info)
                payload = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError, KeyError, RuntimeError):
                continue
            if isinstance(payload, dict) and isinstance(payload.get("pdf_info"), list) and payload["pdf_info"]:
                layout_raw = raw
                layout_name = info.filename
                pages = len(payload["pdf_info"])
                break

        if layout_raw is None:
            raise MinerUResultError("MinerU result archive is missing layout JSON")

        markdown_entry = next(
            (info for info in entries if PurePosixPath(info.filename).name.lower() == "full.md"),
            None,
        )
        if markdown_entry is None:
            markdown_entry = next(
                (info for info in entries if info.filename.lower().endswith(".md")),
                None,
            )
        markdown: str | None = None
        markdown_name: str | None = None
        if markdown_entry is not None and markdown_entry.file_size <= MAX_ARCHIVE_ENTRY_BYTES:
            try:
                markdown = archive.read(markdown_entry).decode("utf-8")
                markdown_name = markdown_entry.filename
            except (UnicodeDecodeError, KeyError, RuntimeError):
                markdown = None
                markdown_name = None

    return MinerUParseResult(
        layout_json=layout_raw,
        markdown=markdown,
        layout_file_name=layout_name,
        markdown_file_name=markdown_name,
        pages=pages,
    )


def new_client(timeout: float) -> httpx.Client:
    """Create the gateway's outbound MinerU batch HTTP client."""
    return httpx.Client(timeout=httpx.Timeout(timeout), follow_redirects=False)


class MinerUBatchClient:
    """Minimal synchronous MinerU v4 batch client with explicit failure modes."""

    def __init__(
        self,
        token: str,
        *,
        base_url: str | None = None,
        request_timeout: float | None = None,
        poll_timeout: float | None = None,
        poll_initial_interval: float | None = None,
        poll_max_interval: float | None = None,
        http_client: httpx.Client | None = None,
        sleep: Callable[[float], None] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.token = (token or "").strip()
        self.base_url = (base_url or settings.MINERU_API_BASE_URL or DEFAULT_BASE_URL).rstrip("/")
        self.request_timeout = (
            settings.MINERU_REQUEST_TIMEOUT_SECONDS if request_timeout is None else request_timeout
        )
        self.poll_timeout = settings.MINERU_POLL_TIMEOUT_SECONDS if poll_timeout is None else poll_timeout
        self.poll_initial_interval = (
            settings.MINERU_POLL_INITIAL_INTERVAL_SECONDS
            if poll_initial_interval is None
            else poll_initial_interval
        )
        self.poll_max_interval = (
            settings.MINERU_POLL_MAX_INTERVAL_SECONDS if poll_max_interval is None else poll_max_interval
        )
        self._http_client = http_client
        self._sleep = sleep or time.sleep
        self._clock = clock or time.monotonic

    def _auth_headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    def _client(self) -> httpx.Client:
        if self._http_client is not None:
            return self._http_client
        return new_client(self.request_timeout)

    def _request_timeout_for(self, deadline: float) -> float:
        remaining = deadline - self._clock()
        if remaining <= 0:
            raise MinerUPollTimeoutError("MinerU parsing timed out")
        return min(self.request_timeout, remaining)

    def _request(
        self,
        method: str,
        url: str,
        *,
        timeout: float | None = None,
        **kwargs: Any,
    ) -> httpx.Response:
        client = self._client()
        request_timeout = self.request_timeout if timeout is None else timeout
        try:
            request = getattr(client, method.lower())
            return request(url, timeout=request_timeout, **kwargs)
        except httpx.HTTPError as exc:
            raise _MinerUTransportError(f"MinerU request failed: {exc}") from exc
        finally:
            if self._http_client is None:
                client.close()

    def _request_upload_url(self, pdf_file_name: str, data_id: str | None, *, deadline: float) -> tuple[str, str]:
        file_info: dict[str, Any] = {"name": pdf_file_name}
        if data_id:
            file_info["data_id"] = data_id
        response = self._request(
            "POST",
            f"{self.base_url}/file-urls/batch",
            timeout=self._request_timeout_for(deadline),
            headers=self._auth_headers(),
            json={"files": [file_info], "model_version": "vlm"},
        )
        payload = _check_response(response, action="MinerU upload link request")
        data = payload.get("data")
        if not isinstance(data, dict):
            raise MinerURequestError("MinerU upload link request returned no data")
        batch_id = data.get("batch_id")
        file_urls = data.get("file_urls")
        if not isinstance(batch_id, str) or not batch_id:
            raise MinerURequestError("MinerU upload link request returned no batch_id")
        if not isinstance(file_urls, list) or not file_urls or not isinstance(file_urls[0], str):
            raise MinerURequestError("MinerU upload link request returned no upload URL")
        return batch_id, file_urls[0]

    def _upload_file(self, upload_url: str, pdf_data: bytes, *, deadline: float) -> None:
        # The signed OSS upload URL accepts raw bytes without a Content-Type header.
        response = self._request(
            "PUT",
            upload_url,
            timeout=self._request_timeout_for(deadline),
            content=pdf_data,
        )
        if response.status_code < 200 or response.status_code >= 300:
            raise MinerURequestError(f"MinerU file upload failed: {_error_message(response)}")

    def _wait_until_retry(self, deadline: float, interval: float, max_interval: float) -> float:
        remaining = deadline - self._clock()
        if remaining <= 0:
            raise MinerUPollTimeoutError("MinerU parsing timed out")
        delay = min(interval, remaining, max_interval)
        self._sleep(delay)
        return min(max(interval * 2, 1.0), max_interval)

    @staticmethod
    def _is_retryable_status(status_code: int) -> bool:
        return status_code == 429 or 500 <= status_code < 600

    def _validate_zip_url(self, zip_url: str) -> str:
        parsed = urlparse(zip_url)
        if parsed.scheme != "https" or not parsed.netloc:
            raise MinerUResultError("MinerU result archive URL must use HTTPS")
        return zip_url

    def _poll_result(self, batch_id: str, data_id: str | None, *, deadline: float) -> str:
        interval = max(0.0, self.poll_initial_interval)
        max_interval = max(interval, self.poll_max_interval)
        url = f"{self.base_url}/extract-results/batch/{batch_id}"
        while True:
            response: httpx.Response | None = None
            try:
                response = self._request(
                    "GET",
                    url,
                    timeout=self._request_timeout_for(deadline),
                    headers=self._auth_headers(),
                )
            except _MinerUTransportError as exc:
                logger.warning("MinerU result poll request failed transiently; retrying: %s", exc)
            if response is not None:
                if self._is_retryable_status(response.status_code):
                    logger.warning(
                        "MinerU result poll returned %s; retrying",
                        response.status_code,
                    )
                else:
                    payload = _check_response(response, action="MinerU result poll")
                    data = payload.get("data")
                    results = data.get("extract_result") if isinstance(data, dict) else None
                    if not isinstance(results, list) or not results:
                        results = []
                    dict_results = [item for item in results if isinstance(item, dict)]
                    result = next(
                        (item for item in dict_results if data_id and item.get("data_id") == data_id),
                        dict_results[0] if dict_results else None,
                    )
                    if result is not None:
                        state = str(result.get("state") or "").lower()
                        if state in _LAYOUT_STATES:
                            zip_url = result.get("full_zip_url")
                            if not isinstance(zip_url, str) or not zip_url:
                                raise MinerUResultError("MinerU result is missing the archive download URL")
                            return self._validate_zip_url(zip_url)
                        if state == "failed":
                            err_msg = str(result.get("err_msg") or "unknown error")
                            raise MinerUParseFailedError(f"MinerU parsing failed: {err_msg[:500]}")

            interval = self._wait_until_retry(deadline, interval, max_interval)

    def _download_archive_once(self, zip_url: str, *, deadline: float) -> bytes:
        timeout = self._request_timeout_for(deadline)
        client = self._client()
        try:
            with client.stream("GET", zip_url, timeout=timeout) as response:
                if self._is_retryable_status(response.status_code):
                    raise _MinerURetryableStatusError(f"HTTP {response.status_code}")
                if response.status_code < 200 or response.status_code >= 300:
                    body = bytearray()
                    for chunk in response.iter_bytes():
                        remaining = _MAX_ERROR_BODY_BYTES - len(body)
                        if remaining <= 0:
                            break
                        body.extend(chunk[:remaining])
                    raise MinerUResultError(
                        "MinerU result archive download failed: "
                        f"{_error_message_from_body(bytes(body), response.status_code)}"
                    )
                content_length = response.headers.get("content-length")
                if content_length:
                    try:
                        declared_size = int(content_length)
                    except ValueError:
                        declared_size = 0
                    if declared_size > MAX_DOWNLOAD_BYTES:
                        raise MinerUResultError("MinerU result archive is too large")
                content = bytearray()
                for chunk in response.iter_bytes():
                    if len(content) + len(chunk) > MAX_DOWNLOAD_BYTES:
                        raise MinerUResultError("MinerU result archive is too large")
                    content.extend(chunk)
                return bytes(content)
        except httpx.HTTPError as exc:
            raise _MinerUTransportError(f"MinerU request failed: {exc}") from exc
        finally:
            if self._http_client is None:
                client.close()

    def _download_archive(self, zip_url: str, *, deadline: float) -> bytes:
        self._validate_zip_url(zip_url)
        interval = max(0.0, self.poll_initial_interval)
        max_interval = max(interval, self.poll_max_interval)
        while True:
            try:
                return self._download_archive_once(zip_url, deadline=deadline)
            except _MinerUTransportError as exc:
                logger.warning("MinerU archive download failed transiently; retrying: %s", exc)
            except _MinerURetryableStatusError as exc:
                logger.warning("MinerU archive download returned %s; retrying", exc)
            except MinerUPollTimeoutError as exc:
                raise MinerUResultError("MinerU result archive download timed out") from exc
            try:
                interval = self._wait_until_retry(deadline, interval, max_interval)
            except MinerUPollTimeoutError as exc:
                raise MinerUResultError("MinerU result archive download timed out") from exc

    def parse_pdf(
        self,
        pdf_data: bytes,
        pdf_file_name: str,
        *,
        data_id: str | None = None,
        on_uploaded: Callable[[], None] | None = None,
    ) -> MinerUParseResult:
        """Upload the PDF, then poll and download its result.

        `on_uploaded` lets the worker switch from the uploading step to parsing
        right after the PUT finishes and before MinerU result polling begins.
        """
        if not self.token:
            raise MinerUNotConfiguredError()
        data_id = normalize_mineru_data_id(data_id)
        deadline = self._clock() + max(0.0, self.poll_timeout)
        batch_id, upload_url = self._request_upload_url(pdf_file_name, data_id, deadline=deadline)
        self._upload_file(upload_url, pdf_data, deadline=deadline)
        if on_uploaded is not None:
            on_uploaded()
        zip_url = self._poll_result(batch_id, data_id, deadline=deadline)
        zip_bytes = self._download_archive(zip_url, deadline=deadline)
        result = extract_mineru_zip_result(zip_bytes)
        logger.info(
            "MinerU parsed %s into %s pages (%s)",
            pdf_file_name,
            result.pages,
            result.layout_file_name,
        )
        return result
