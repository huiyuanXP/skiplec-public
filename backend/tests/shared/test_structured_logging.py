"""Behavioral tests for the public application logger boundary."""

import hashlib
import hmac
import io
import json
import logging
import traceback
from contextlib import contextmanager
from dataclasses import asdict
from uuid import uuid4

from app.billing.usage_record import UsageRecord
from app.shared.logger import get_logger

_FIXTURE_JWT = ".".join(("eyJhbGciOiJIUzI1NiJ9", "payload", "signature"))


@contextmanager
def _capture_application_log():
    """Capture one application logger without changing the production formatter."""
    logger = get_logger(f"test.structured_logging.{uuid4()}")
    original_handlers = list(logger.handlers)
    original_propagate = logger.propagate
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(original_handlers[0].formatter)
    logger.handlers = [handler]
    logger.propagate = False
    try:
        yield logger, stream
    finally:
        logger.handlers = original_handlers
        logger.propagate = original_propagate


def test_get_logger_emits_required_json_event_fields(monkeypatch):
    """A legacy %-formatted log call emits one correlated JSON event."""
    monkeypatch.setenv("ENV", "test")
    monkeypatch.setenv("AWS_REGION", "ap-southeast-1")

    with _capture_application_log() as (logger, stream):
        logger.info(
            "Processed %s",
            "lecture",
            extra={
                "event_domain": "workflow",
                "event_action": "process",
                "event_outcome": "success",
                "request_id": "req-123",
            },
        )

    event = json.loads(stream.getvalue())
    assert event["message"] == "Processed lecture"
    assert event["level"] == "info"
    assert event["service.name"] == "skiplec-backend"
    assert event["deployment.environment"] == "test"
    assert event["cloud.region"] == "ap-southeast-1"
    assert event["event.domain"] == "workflow"
    assert event["event.action"] == "process"
    assert event["event.outcome"] == "success"
    assert event["request_id"] == "req-123"
    assert event["event_id"]
    assert event["_time"].endswith("Z")


def test_get_logger_sanitizes_structured_fields_and_hmacs_identifiers(monkeypatch):
    """Structured context keeps metrics but never emits payloads or raw identifiers."""
    hmac_key = "test-only-structured-log-key"
    monkeypatch.setenv("LOG_HMAC_KEY", hmac_key)
    raw_user_id = "user_clerk-sensitive-123"
    raw_storage_key = "users/alice/tasks/private/lecture.pdf"
    prohibited_values = {
        "private prompt text",
        "private message text",
        "private note content",
        "alice@example.test",
        "lecture.pdf",
        _FIXTURE_JWT,
        "session=private-cookie",
        "Bearer private-auth-token",
        "cus_private_stripe_id",
        "https://bucket.example.test/object?X-Amz-Signature=private",
        "private-etag",
        "private-secret",
        "private-cloudflare-token",
        "sk-private-fragment",
    }

    with _capture_application_log() as (logger, stream):
        logger.info(
            "Chat request completed",
            extra={
                "event_domain": "llm",
                "event_action": "chat",
                "event_outcome": "success",
                "fields": {
                    "provider": "dmxapi",
                    "model": "gpt-safe",
                    "prompt_tokens": 12,
                    "completion_tokens": 5,
                    "http": {"route": "/api/chat", "method": "POST", "status_code": 200},
                    "clerk_user_id": raw_user_id,
                    "s3_key": raw_storage_key,
                    "prompt": "private prompt text",
                    "messages": [{"content": "private message text"}],
                    "content": "private note content",
                    "email": "alice@example.test",
                    "filename": "lecture.pdf",
                    "jwt": _FIXTURE_JWT,
                    "cookie": "session=private-cookie",
                    "authorization": "Bearer private-auth-token",
                    "stripe_customer_id": "cus_private_stripe_id",
                    "presigned_url": "https://bucket.example.test/object?X-Amz-Signature=private",
                    "url": "https://bucket.example.test/object?X-Amz-Signature=private",
                    "etag": "private-etag",
                    "secret": "private-secret",
                    "cloudflare_token": "private-cloudflare-token",
                    "key_fragment": "sk-private-fragment",
                },
            },
        )

    event = json.loads(stream.getvalue())
    assert event["provider"] == "dmxapi"
    assert event["model"] == "gpt-safe"
    assert event["prompt_tokens"] == 12
    assert event["completion_tokens"] == 5
    assert event["http.route"] == "/api/chat"
    assert event["http.method"] == "POST"
    assert event["http.status_code"] == 200
    assert event["user.id_hmac"] == hmac.new(hmac_key.encode(), raw_user_id.encode(), hashlib.sha256).hexdigest()
    assert event["storage.id_hmac"] == hmac.new(hmac_key.encode(), raw_storage_key.encode(), hashlib.sha256).hexdigest()

    serialized = json.dumps(event)
    assert raw_user_id not in serialized
    assert raw_storage_key not in serialized
    for prohibited in prohibited_values:
        assert prohibited not in serialized


def test_an_unwritten_usage_record_can_be_rebuilt_from_its_log():
    """The log is the only trace of a call whose usage never reached the database."""
    record = UsageRecord(
        "call_1", "user_1", "chat", "vibe", "pi", "builtin", "chat", "gpt-safe", "paper-title-0123456789ab", "success",
        "tokens", 10, 4, 3, 2, 1, 0.5, True,
    )  # fmt: skip
    with _capture_application_log() as (logger, stream):
        logger.error("Gateway usage recording failed", extra={"fields": asdict(record)})

    event = json.loads(stream.getvalue())
    expected = asdict(record)
    # A paper's task id contains its title, and an endpoint may be named by the user.
    for private in ("clerk_user_id", "task_id", "endpoint"):
        del expected[private]
        assert private not in event
    assert {name: event.get(name) for name in expected} == expected
    assert "user_1" not in stream.getvalue() and "paper-title" not in stream.getvalue()


def test_get_logger_omits_sensitive_values_from_free_text_message():
    """Legacy formatting cannot bypass the structured-field privacy boundary."""
    prohibited_values = (
        "alice@example.test",
        "private-username",
        "user_private-clerk-id",
        "private-lecture.pdf",
        "/private/users/alice/lecture.pdf",
        "users/alice/tasks/private/lecture.pdf",
        "private-etag",
        "https://bucket.example.test/object?X-Amz-Signature=private",
        "private prompt text",
        "private message text",
        "cus_private-stripe-id",
        "sk-" + "private-provider-fragment",
        _FIXTURE_JWT,
        "session=private-cookie",
        "Bearer private-auth-token",
    )

    with _capture_application_log() as (logger, stream):
        logger.info(
            "Security leak email=%s username=%s clerk_id=%s filename=%s file_path=%s "
            "s3_key=%s etag=%s presigned_url=%s prompt=%s messages=%s stripe_id=%s "
            "api_key_fragment=%s jwt=%s cookie=%s authorization=%s",
            *prohibited_values,
        )

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    serialized = json.dumps(event)
    for prohibited in prohibited_values:
        assert prohibited not in serialized


def test_get_logger_does_not_propagate_unformatted_record_to_root():
    """Lambda/root handlers cannot emit a second plaintext copy beside the JSON event."""
    root = logging.getLogger()
    stream = io.StringIO()
    root_handler = logging.StreamHandler(stream)
    root.addHandler(root_handler)
    try:
        get_logger(f"test.structured_logging.root.{uuid4()}").info("Authorization: Bearer private-root-token")
    finally:
        root.removeHandler(root_handler)

    assert stream.getvalue() == ""


def test_get_logger_sanitizes_exception_before_unformatted_handlers_observe_record():
    """Sentry or another attached handler cannot observe raw exception text."""
    secret = "opaque-private-handler-exception"
    header_secret = "Bearer private-handler-token"
    logger = get_logger(f"test.structured_logging.handler.{uuid4()}")
    stream = io.StringIO()
    raw_handler = logging.StreamHandler(stream)
    logger.addHandler(raw_handler)
    try:
        logger.info("Authorization: %s", header_secret)
        try:
            raise RuntimeError(secret)
        except RuntimeError:
            logger.exception("Provider request failed")
    finally:
        logger.removeHandler(raw_handler)

    raw_output = stream.getvalue()
    assert secret not in raw_output
    assert header_secret not in raw_output
    assert "Traceback" not in raw_output


def test_get_logger_sanitizes_structured_context_before_handlers_observe_record(monkeypatch):
    """Sentry-like handlers receive allowlisted fields, not the original extra payload."""
    monkeypatch.delenv("LOG_HMAC_KEY", raising=False)
    secret = "user_private-handler-id"
    captured: list[logging.LogRecord] = []

    class CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            captured.append(record)

    logger = get_logger(f"test.structured_logging.context-handler.{uuid4()}")
    handler = CaptureHandler()
    logger.addHandler(handler)
    try:
        logger.info(
            "Provider request completed",
            extra={
                "fields": {
                    "provider": "dmxapi",
                    "clerk_user_id": secret,
                    "prompt": "private prompt payload",
                    "detail": "opaque-private-extra-value",
                }
            },
        )
    finally:
        logger.removeHandler(handler)

    assert captured
    record_payload = repr(captured[0].__dict__)
    assert captured[0].__dict__["fields"] == {"provider": "dmxapi"}
    assert secret not in record_payload
    assert "private prompt payload" not in record_payload
    assert "opaque-private-extra-value" not in record_payload


def test_get_logger_sanitizes_event_metadata_and_stack_info_before_handlers_observe_record():
    """Standard event fields and stack dumps cannot carry attacker-controlled payloads."""
    secret = "Bearer private-metadata-token"
    raw_stream = io.StringIO()
    raw_handler = logging.StreamHandler(raw_stream)
    with _capture_application_log() as (logger, json_stream):
        logger.addHandler(raw_handler)
        try:
            logger.error(
                "Provider request failed",
                stack_info=True,
                extra={
                    "event_domain": "llm",
                    "event_action": "provider_request",
                    "event_outcome": "failure",
                    "request_id": secret,
                },
            )
        finally:
            logger.removeHandler(raw_handler)

    event = json.loads(json_stream.getvalue())
    assert event["request_id"] == ""
    assert secret not in json.dumps(event)
    raw_output = raw_stream.getvalue()
    assert secret not in raw_output
    assert "Stack (most recent call last)" not in raw_output


def test_get_logger_preserves_free_text_formatting_and_exception_info():
    """Existing logger.exception calls retain their message and traceback."""
    with _capture_application_log() as (logger, stream):
        try:
            raise ValueError("safe failure detail")
        except ValueError:
            logger.exception(
                "Processing %s",
                "failed",
                extra={"event_domain": "workflow", "event_action": "process"},
            )

    event = json.loads(stream.getvalue())
    assert event["message"] == "Processing failed"
    assert event["event.outcome"] == "failure"
    assert event["exception.type"] == "ValueError"
    assert event["exception.message"] == "Exception details omitted"
    assert "test_structured_logging.py" in event["exception.stacktrace"]
    assert "test_get_logger_preserves_free_text_formatting_and_exception_info" in event["exception.stacktrace"]
    assert "safe failure detail" not in json.dumps(event)


def test_get_logger_omits_exception_payload_but_keeps_safe_stack_frame():
    """Exception diagnostics identify code location without serializing exception text."""
    secret = "Bearer private-exception-token"
    with _capture_application_log() as (logger, stream):
        try:
            raise RuntimeError(f"provider failed with {secret}")
        except RuntimeError:
            logger.exception(
                "Provider request failed",
                extra={"event_domain": "llm", "event_action": "provider_request"},
            )

    event = json.loads(stream.getvalue())
    assert event["message"] == "Provider request failed"
    assert event["exception.type"] == "RuntimeError"
    assert event["exception.message"] == "Exception details omitted"
    assert "test_structured_logging.py" in event["exception.stacktrace"]
    assert "test_get_logger_omits_exception_payload_but_keeps_safe_stack_frame" in event["exception.stacktrace"]
    serialized = json.dumps(event)
    assert secret not in serialized
    assert "provider failed with" not in serialized


def test_get_logger_omits_preformatted_traceback_message():
    """A legacy traceback.format_exc call cannot serialize its exception payload."""
    secret = "opaque-private-formatted-traceback"
    with _capture_application_log() as (logger, stream):
        try:
            raise RuntimeError(secret)
        except RuntimeError:
            logger.error(traceback.format_exc())

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    assert secret not in json.dumps(event)


def test_get_logger_omits_exception_object_used_as_format_argument():
    """Legacy error calls cannot serialize an exception object's arbitrary text."""
    secret = "opaque-private-exception-detail"

    with _capture_application_log() as (logger, stream):
        logger.error("Provider request failed: %s", RuntimeError(secret))

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    assert secret not in json.dumps(event)


def test_get_logger_omits_dynamic_error_detail_embedded_in_message():
    """Legacy f-string error logs cannot bypass exception-detail sanitizing."""
    secret = "opaque-private-fstring-detail"

    with _capture_application_log() as (logger, stream):
        logger.error(f"Provider operation failed: {secret}")

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    assert secret not in json.dumps(event)


def test_get_logger_omits_sensitive_label_value_embedded_in_fstring():
    """Already-formatted identifier labels are sanitized without relying on record args."""
    secret = "private-plain-username"

    with _capture_application_log() as (logger, stream):
        logger.info(f"Authenticated username={secret}")

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    assert secret not in json.dumps(event)


def test_same_origin_presigned_url_is_redacted_in_messages_and_media_diagnostics():
    url = "/my-app-storage/object?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=private"
    with _capture_application_log() as (logger, stream):
        logger.info(
            "Redirect to %r",
            url,
            extra={"event_domain": "media_processing", "fields": {"stderr": f"input={url} failed"}},
        )

    event = json.loads(stream.getvalue())
    assert event["message"] == "Sensitive log details omitted"
    assert "private" not in event["stderr"]
    assert "failed" in event["stderr"]


def test_media_diagnostics_keep_errors_and_redact_sensitive_fragments():
    with _capture_application_log() as (logger, stream):
        logger.error(
            "FFmpeg failed",
            extra={
                "event_domain": "media_processing",
                "fields": {
                    "stderr": (
                        "moov atom not found /tmp/private/source.mkv secret.pdf alice@example.org "
                        "https://private.invalid/abc Bearer private-key sk-test12345\n"
                        "Invalid data found"
                    ),
                    "probe_stderr": "cannot read s3://bucket/key\napi_key=confidential",
                    "returncode": True,
                    "probe_returncode": 1,
                    "readable_seconds": float("inf"),
                    "expected_seconds": "5",
                    "stdout": "private data",
                },
            },
        )

    event = json.loads(stream.getvalue())
    assert event["stderr"] == "moov atom not found" + " [redacted]" * 6 + "\nInvalid data found"
    assert event["probe_stderr"] == "cannot read [redacted]\n[redacted]"
    assert event["probe_returncode"] == 1
    assert {"stdout", "returncode", "readable_seconds", "expected_seconds"}.isdisjoint(event)


def test_other_processes_keep_stderr_private():
    with _capture_application_log() as (logger, stream):
        logger.error("agent_cli_bad_output", extra={"returncode": 1, "stderr": "private input"})

    assert "stderr" not in json.loads(stream.getvalue())
