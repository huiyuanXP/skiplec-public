"""
S3 object storage service.

Provides a unified interface for S3-compatible object storage operations
including upload, download, delete, list, and presigned URL generation.

Moved from app.services.s3_service to app.shared.s3_service during codebase restructuring.
"""

import os
import time
from collections.abc import Iterator
from contextlib import suppress
from urllib.parse import urlsplit

import boto3
from botocore.compat import set_socket_timeout
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError, ConnectionClosedError, HTTPClientError, ReadTimeoutError
from botocore.response import StreamingBody
from botocore.retries.standard import RetryContext, ThrottledRetryableChecker
from urllib3 import exceptions as urllib3_errors

from app.core.config import settings
from app.shared.logger import get_logger
from app.shared.s3_service.page_reads import PageRead, active_page_read

logger = get_logger(__name__)


# Pin background, write and streaming defaults across SDK upgrades and environment changes.
DEFAULT_SOCKET_SECONDS = 60
# A silent store costs two waits plus backoff (~11s, ~22s with one browser retry, under 30s).
# Socket waits reset as data arrives, so large transfers can keep making progress.
PAGE_READ_SOCKET_SECONDS = 5
PAGE_READ_CALL_SECONDS = 10


class _PageReadSession:
    def __init__(self, session):
        self._session = session

    def send(self, request):
        response = self._session.send(request)
        if request.stream_output and response.status_code >= 300:
            # Botocore caches error bodies. Read them inside the endpoint's retry boundary.
            try:
                _ = response.content
            except urllib3_errors.ReadTimeoutError as exc:
                raise ReadTimeoutError(endpoint_url=request.url, error=exc) from exc
            except urllib3_errors.ProtocolError as exc:
                raise ConnectionClosedError(endpoint_url=request.url, request=request, error=exc) from exc
            except urllib3_errors.HTTPError as exc:
                raise HTTPClientError(request=request, error=exc) from exc
        return response

    def close(self):
        self._session.close()


class _PageReadBody(StreamingBody):
    def __init__(self, body: StreamingBody, state: PageRead):
        # Keep the SDK body's length and checksum validation in the read path.
        super().__init__(body, None)
        self._state = state
        self._restored = False

    def read(self, amt=None):
        if self._state.responded and not self._restored:
            # A fully buffered response may already have released its socket.
            with suppress(AttributeError):
                set_socket_timeout(self._raw_stream._raw_stream, DEFAULT_SOCKET_SECONDS)
            self._restored = True
        try:
            return super().read(amt)
        except BotoCoreError as exc:
            if not self._state.responded:
                self._state.fault = exc
            raise


def _register_page_read_hooks(client, state: PageRead) -> None:
    # s3transfer worker threads share this client but run outside the request context.
    def before_call(context, **kwargs):
        if state.fault is not None and not state.responded:
            raise state.fault
        context["page_read_started"] = time.monotonic()

    def needs_retry(request_dict, caught_exception, **kwargs):
        if caught_exception is not None:
            started = request_dict["context"]["page_read_started"]
            if time.monotonic() - started >= PAGE_READ_CALL_SECONDS:
                raise caught_exception

    def after_error(exception, **kwargs):
        if isinstance(exception, BotoCoreError) and not state.responded:
            state.fault = exception

    def after_call(http_response, parsed, model, **kwargs):
        # Botocore raises ClientError after this event, once retries are exhausted.
        status = http_response.status_code
        if status < 400 or state.responded:
            return
        attempts = parsed.get("ResponseMetadata", {}).get("RetryAttempts", 0) + 1
        context = RetryContext(attempt_number=attempts, parsed_response=parsed)
        if status >= 500 or status == 429 or ThrottledRetryableChecker().is_retryable(context):
            state.fault = ClientError(parsed, model.name)

    def after_get(parsed, **kwargs):
        body = parsed.get("Body")
        if isinstance(body, StreamingBody):
            parsed["Body"] = _PageReadBody(body, state)

    client._endpoint.http_session = _PageReadSession(client._endpoint.http_session)
    events = client.meta.events
    events.register("before-call.s3", before_call)
    events.register_first("needs-retry.s3", needs_retry)
    events.register("after-call-error.s3", after_error)
    events.register("after-call.s3", after_call)
    events.register("after-call.s3.GetObject", after_get)


def _storage_event(action: str, outcome: str, **fields) -> dict:
    return {
        "event_domain": "storage",
        "event_action": action,
        "event_outcome": outcome,
        "fields": {name: value for name, value in fields.items() if value is not None},
    }


def _build_s3_client_kwargs(
    endpoint_url: str | None = None, region_name: str | None = None, *, page_read: bool = False
) -> dict:
    """Build boto3 S3 client kwargs that work for both static and temporary credentials.

    When running under an IAM role (AWS Lambda execution role, ECS task role,
    or EC2 instance role), AWS_SESSION_TOKEN is set by the runtime alongside
    AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY. Passing only the access key
    and secret key to boto3 — without the session token — makes boto3 treat
    them as permanent credentials, so STS signature verification fails and
    the S3 service responds with 403 Forbidden.

    The fix: when AWS_SESSION_TOKEN is present, skip explicit credential
    parameters and let boto3's default credential chain resolve them — it
    handles the session token automatically. For Railway/local dev and ECS
    oneoff (which forward static IAM user credentials), we keep passing the
    static credentials explicitly.

    SigV4 is pinned because botocore presigns with SigV2 by default in some
    regions and for custom endpoints, and S3-compatible stores such as
    SeaweedFS reject SigV2 URLs that override response headers. A SigV4 URL
    is scoped to a region, so `region_name` must match the bucket's region.
    """
    timeout = PAGE_READ_SOCKET_SECONDS if page_read else DEFAULT_SOCKET_SECONDS
    kwargs: dict = {
        "config": Config(
            signature_version="s3v4",
            connect_timeout=timeout,
            read_timeout=timeout,
            # Five attempts let fast failures such as connection refusals recover over several seconds.
            retries={"mode": "legacy", "total_max_attempts": 5},
        ),
        "endpoint_url": endpoint_url if endpoint_url is not None else getattr(settings, "S3_ENDPOINT_URL", None),
        "region_name": region_name or getattr(settings, "AWS_REGION", "us-east-1"),
    }
    if not os.environ.get("AWS_SESSION_TOKEN"):
        # No temporary credentials detected → use explicit static credentials from settings.
        kwargs["aws_access_key_id"] = getattr(settings, "AWS_ACCESS_KEY_ID", None)
        kwargs["aws_secret_access_key"] = getattr(settings, "AWS_SECRET_ACCESS_KEY", None)
    return kwargs


def _browser_presigned_url(url: str) -> str:
    """Keep the signed path and query verbatim when the proxy supplies the signed Host."""
    if settings.S3_PRESIGN_ENDPOINT_URL == "/":
        parts = urlsplit(url)
        return f"{parts.path}?{parts.query}"
    return url


class S3Service:
    """AWS S3 and S3-compatible object storage."""

    def __init__(self, bucket_name: str | None = None, region_name: str | None = None):
        """Initialize S3 Service with optional bucket name and region override."""
        self.bucket_name = bucket_name or getattr(settings, "S3_BUCKET_NAME", "my-app-storage")
        self.region_name = region_name
        state = active_page_read()
        kwargs = _build_s3_client_kwargs(region_name=region_name, page_read=state is not None)
        self.s3_client = boto3.client("s3", **kwargs)
        if state is not None:
            _register_page_read_hooks(self.s3_client, state)

    def create_bucket(self, bucket_name: str | None = None) -> bool:
        """Create a new bucket."""
        bucket = bucket_name or self.bucket_name
        try:
            self.s3_client.create_bucket(Bucket=bucket)
            logger.info("S3 bucket created", extra=_storage_event("bucket_create", "success"))
            return True
        except ClientError:
            logger.error(
                "S3 bucket creation failed",
                exc_info=True,
                extra=_storage_event("bucket_create", "failure"),
            )
            return False

    def list_buckets(self) -> list[str]:
        """List all buckets."""
        try:
            response = self.s3_client.list_buckets()
            return [bucket["Name"] for bucket in response["Buckets"]]
        except ClientError:
            logger.error(
                "S3 bucket listing failed",
                exc_info=True,
                extra=_storage_event("bucket_list", "failure"),
            )
            return []

    def upload_file(
        self,
        local_file_path: str,
        destination_key: str,
        bucket_name: str | None = None,
        content_type: str | None = None,
    ) -> bool:
        """Upload a file to S3."""
        bucket = bucket_name or self.bucket_name
        extra_args = {"ContentType": content_type} if content_type else {}

        try:
            self.s3_client.upload_file(local_file_path, bucket, destination_key, ExtraArgs=extra_args)
            logger.debug(
                "File uploaded to S3",
                extra=_storage_event(
                    "object_upload",
                    "success",
                    file_path=local_file_path,
                    s3_key=destination_key,
                ),
            )
            return True
        except ClientError:
            logger.error(
                "S3 file upload failed",
                exc_info=True,
                extra=_storage_event(
                    "object_upload",
                    "failure",
                    file_path=local_file_path,
                    s3_key=destination_key,
                ),
            )
            return False

    def download_file(
        self,
        source_key: str,
        destination_file_path: str,
        bucket_name: str | None = None,
        *,
        strict: bool = False,
    ) -> bool:
        """Download a file from S3; strict propagates errors so False only denotes a missing key."""
        bucket = bucket_name or self.bucket_name
        try:
            self.s3_client.download_file(bucket, source_key, destination_file_path)
            logger.debug(
                "File downloaded from S3",
                extra=_storage_event(
                    "object_download",
                    "success",
                    s3_key=source_key,
                    file_path=destination_file_path,
                ),
            )
            return True
        except ClientError as e:
            error_code = e.response.get("Error", {}).get("Code", "")
            http_status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            if error_code in ("404", "NoSuchKey") or http_status == 404:
                logger.warning(
                    "S3 object not found",
                    extra=_storage_event("object_download", "failure", s3_key=source_key),
                )
            elif strict:
                raise
            else:
                logger.error(
                    "S3 file download failed",
                    exc_info=True,
                    extra=_storage_event(
                        "object_download",
                        "failure",
                        s3_key=source_key,
                        file_path=destination_file_path,
                    ),
                )
            return False

    def delete_file(self, key: str, bucket_name: str | None = None, *, missing_ok: bool = False) -> bool:
        """Delete a file from S3."""
        bucket = bucket_name or self.bucket_name
        try:
            self.s3_client.delete_object(Bucket=bucket, Key=key)
            logger.debug(
                "S3 object deleted",
                extra=_storage_event("object_delete", "success", s3_key=key),
            )
            return True
        except ClientError as exc:
            if missing_ok and exc.response.get("Error", {}).get("Code") in ("404", "NoSuchKey"):
                return True
            logger.error(
                "S3 object deletion failed",
                exc_info=True,
                extra=_storage_event("object_delete", "failure", s3_key=key),
            )
            return False

    def object_exists(
        self,
        key: str,
        bucket_name: str | None = None,
        *,
        strict: bool = False,
    ) -> bool:
        """Check if an object exists in S3 (uses head_object); strict propagates errors."""
        bucket = bucket_name or self.bucket_name
        try:
            self.s3_client.head_object(Bucket=bucket, Key=key)
            return True
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            http_status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            if code in ("404", "NoSuchKey") or http_status == 404:
                return False
            if strict:
                raise
            logger.error(
                "S3 object existence check failed",
                exc_info=True,
                extra=_storage_event("object_exists", "failure", s3_key=key),
            )
            return False

    def get_object_metadata(self, key: str, bucket_name: str | None = None, *, strict: bool = False) -> dict | None:
        """
        Get object metadata (size, last_modified) via head_object.

        Returns:
            dict with 'size' (int) and 'last_modified' (datetime), or None if not found.
            `strict` propagates service errors so None only denotes a missing key.
        """
        bucket = bucket_name or self.bucket_name
        try:
            resp = self.s3_client.head_object(Bucket=bucket, Key=key)
            return {
                "size": resp.get("ContentLength", 0),
                "last_modified": resp.get("LastModified"),
            }
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey"):
                return None
            if strict:
                raise
            logger.error(
                "S3 object metadata read failed",
                exc_info=True,
                extra=_storage_event("object_metadata_read", "failure", s3_key=key),
            )
            return None

    def get_object_bytes(self, key: str, bucket_name: str | None = None, *, strict: bool = False) -> bytes | None:
        """Strict reads propagate service errors so None only denotes a missing key."""
        bucket = bucket_name or self.bucket_name
        try:
            resp = self.s3_client.get_object(Bucket=bucket, Key=key)
            return resp["Body"].read()
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey"):
                return None
            if strict:
                raise
            logger.error(
                "S3 object read failed",
                exc_info=True,
                extra=_storage_event("object_read", "failure", s3_key=key),
            )
            return None

    def iter_object_chunks(
        self,
        key: str,
        *,
        chunk_size: int = 1024 * 1024,
        bucket_name: str | None = None,
    ) -> Iterator[bytes]:
        """Stream an object in bounded chunks; missing keys raise FileNotFoundError."""
        bucket = bucket_name or self.bucket_name
        if chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        try:
            resp = self.s3_client.get_object(Bucket=bucket, Key=key)
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            http_status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0)
            if code in ("404", "NoSuchKey") or http_status == 404:
                raise FileNotFoundError(key) from None
            raise
        body = resp["Body"]
        try:
            while True:
                chunk = body.read(chunk_size)
                if not chunk:
                    break
                yield chunk
        finally:
            close = getattr(body, "close", None)
            if callable(close):
                close()

    def get_object_range(
        self,
        key: str,
        start: int,
        end: int,
        bucket_name: str | None = None,
    ) -> dict | None:
        """Read bytes `start..end` (inclusive) from an object.

        Missing keys and zero-byte objects requested from offset 0 return None so
        range readers yield empty content; access and transport errors propagate
        so callers never mistake a failed storage read for a missing video.
        """
        bucket = bucket_name or self.bucket_name
        try:
            return self.s3_client.get_object(Bucket=bucket, Key=key, Range=f"bytes={start}-{end}")
        except ClientError as e:
            code = e.response.get("Error", {}).get("Code", "")
            if code in ("404", "NoSuchKey"):
                return None
            status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            if start == 0 and end >= 0 and (code in ("416", "InvalidRange") or status == 416):
                return None
            raise

    def put_object_bytes(
        self,
        key: str,
        data: bytes,
        bucket_name: str | None = None,
        content_type: str | None = None,
    ) -> bool:
        """Write bytes to S3. Returns True on success."""
        bucket = bucket_name or self.bucket_name
        extra = {"ContentType": content_type} if content_type else {}
        try:
            self.s3_client.put_object(Bucket=bucket, Key=key, Body=data, **extra)
            logger.debug(
                "S3 object stored",
                extra=_storage_event("object_put", "success", s3_key=key, size_bytes=len(data)),
            )
            return True
        except ClientError:
            logger.error(
                "S3 object store failed",
                exc_info=True,
                extra=_storage_event("object_put", "failure", s3_key=key),
            )
            return False

    def list_files(self, prefix: str | None = None, bucket_name: str | None = None) -> list[dict]:
        """List files in a bucket with pagination support."""
        bucket = bucket_name or self.bucket_name
        files = []
        try:
            paginator = self.s3_client.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=bucket, Prefix=prefix or ""):
                for obj in page.get("Contents", []):
                    files.append(
                        {
                            "name": obj["Key"],
                            "size": obj["Size"],
                            "last_modified": obj["LastModified"],
                        }
                    )
            return files
        except ClientError:
            logger.error(
                "S3 object listing failed",
                exc_info=True,
                extra=_storage_event("object_list", "failure", s3_key=prefix),
            )
            return []

    def list_files_strict(self, prefix: str | None = None, bucket_name: str | None = None) -> list[dict]:
        """List files in a bucket and propagate S3 errors."""
        bucket = bucket_name or self.bucket_name
        files = []
        paginator = self.s3_client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix or ""):
            for obj in page.get("Contents", []):
                files.append(
                    {
                        "name": obj["Key"],
                        "size": obj["Size"],
                        "last_modified": obj["LastModified"],
                    }
                )
        return files

    def upload_fileobj(
        self,
        fileobj,
        destination_key: str,
        bucket_name: str | None = None,
        content_type: str | None = None,
    ) -> bool:
        """Upload a file-like object to S3.

        Args:
            fileobj: A file-like object (BytesIO, SpooledTemporaryFile, etc.)
            destination_key: The S3 key to upload to
            bucket_name: Optional bucket name override
            content_type: Optional content type for the object

        Returns:
            True if upload succeeded, False otherwise
        """
        bucket = bucket_name or self.bucket_name
        extra_args = {"ContentType": content_type} if content_type else {}

        try:
            self.s3_client.upload_fileobj(fileobj, bucket, destination_key, ExtraArgs=extra_args)
            logger.debug(
                "File object uploaded to S3",
                extra=_storage_event("object_upload", "success", s3_key=destination_key),
            )
            return True
        except ClientError:
            logger.error(
                "S3 file object upload failed",
                exc_info=True,
                extra=_storage_event("object_upload", "failure", s3_key=destination_key),
            )
            return False

    def generate_signed_url(
        self,
        key: str,
        expiration_seconds: int = 3600,
        bucket_name: str | None = None,
        *,
        content_disposition: str | None = None,
    ) -> str | None:
        """Generate a presigned GET URL, root-relative for a same-origin proxy."""
        bucket = bucket_name or self.bucket_name
        params = {"Bucket": bucket, "Key": key}
        if content_disposition:
            params["ResponseContentDisposition"] = content_disposition
        try:
            url = self._presign_client.generate_presigned_url(
                "get_object",
                Params=params,
                ExpiresIn=expiration_seconds,
            )
            return _browser_presigned_url(url)
        except ClientError:
            logger.error(
                "S3 signed download URL generation failed",
                exc_info=True,
                extra=_storage_event("download_url_presign", "failure", s3_key=key),
            )
            return None

    @property
    def _presign_client(self):
        """Sign for the internal Host unless a distinct absolute endpoint is configured."""
        presign_url = getattr(settings, "S3_PRESIGN_ENDPOINT_URL", None)
        if not presign_url or presign_url in ("/", settings.S3_ENDPOINT_URL):
            return self.s3_client

        if not hasattr(self, "_presign_client_instance"):
            self._presign_client_instance = boto3.client(
                "s3",
                **_build_s3_client_kwargs(endpoint_url=presign_url, region_name=self.region_name),
            )
        return self._presign_client_instance

    def generate_presigned_upload_url(
        self,
        key: str,
        content_type: str = "application/octet-stream",
        expiration_seconds: int = 3600,
        bucket_name: str | None = None,
    ) -> str | None:
        """Generate a presigned URL for uploading (PUT) a file directly to S3.

        The client can PUT the file body to this URL with the matching Content-Type
        header. No authentication is needed for the PUT request itself.

        Args:
            key: S3 object key
            content_type: MIME type the client must send in Content-Type header
            expiration_seconds: URL validity in seconds (default 1 hour)
            bucket_name: Optional bucket override

        Returns:
            Presigned PUT URL, root-relative for a same-origin proxy, or None on failure.
        """
        bucket = bucket_name or self.bucket_name
        try:
            url = self._presign_client.generate_presigned_url(
                "put_object",
                Params={
                    "Bucket": bucket,
                    "Key": key,
                    "ContentType": content_type,
                },
                ExpiresIn=expiration_seconds,
            )
            return _browser_presigned_url(url)
        except ClientError:
            logger.error(
                "S3 signed upload URL generation failed",
                exc_info=True,
                extra=_storage_event("upload_url_presign", "failure", s3_key=key),
            )
            return None
