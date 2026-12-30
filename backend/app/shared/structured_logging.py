"""JSON formatting for application logs sent to stdout and CloudWatch."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import math
import os
import re
import traceback
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from app.shared.sentry_filtering import redact_share_credentials

_STANDARD_LOG_RECORD_FIELDS = frozenset(logging.makeLogRecord({}).__dict__) | {"message", "asctime"}
_EVENT_METADATA_FIELDS = frozenset(
    {
        "event.domain",
        "event_domain",
        "event.action",
        "event_action",
        "event.outcome",
        "event_outcome",
        "trace_id",
        "span_id",
        "request_id",
    }
)
_INTERNAL_RECORD_FIELDS = frozenset({"_structured_exception_type", "_structured_exception_stacktrace"})
_AGGREGATE_TOKEN_FIELDS = frozenset(
    {
        "inputtokens",
        "outputtokens",
        "cachereadtokens",
        "cachewritetokens",
        "prompttokens",
        "completiontokens",
        "totaltokens",
        "tokencount",
    }
)
_SAFE_TEXT_FIELDS = frozenset(
    {
        "historymode",
        "httpmethod",
        "httproute",
        "model",
        "packageid",
        "planningmodel",
        "planningprovider",
        "provider",
        "callid",
        "capability",
        "plugin",
        "purpose",
        "ragmode",
        "status",
        "unit",
    }
)
_SAFE_NUMERIC_FIELDS = _AGGREGATE_TOKEN_FIELDS | frozenset(
    {
        "amount",
        "attemptcount",
        "balance",
        "basemessagecount",
        "chunkcount",
        "chunkindex",
        "citationbiascount",
        "citationcount",
        "cost",
        "elapsedms",
        "expectedseconds",
        "factor",
        "filecount",
        "filesizebytes",
        "finalmessagecount",
        "httpstatuscode",
        "keywordcount",
        "partcount",
        "preferredsourcecount",
        "probeoutput",
        "probereturncode",
        "quantity",
        "readableseconds",
        "retrievalcharactercount",
        "returncode",
        "sizebytes",
        "subquerycount",
        "tokensadded",
    }
)
_SAFE_CATEGORY_VALUE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/+\-]{0,127}")
_SAFE_ROUTE_VALUE = re.compile(r"/[A-Za-z0-9._~:/{}+\-]{0,255}")
_SAFE_HMAC_VALUE = re.compile(r"[a-f0-9]{64}")
_SAFE_EVENT_METADATA_VALUE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._\-]{0,127}")
_FORBIDDEN_FIELD_FRAGMENTS = (
    "prompt",
    "messages",
    "content",
    "jwt",
    "cookie",
    "authorization",
    "authheader",
    "headers",
    "stripe",
    "presigned",
    "etag",
    "secret",
    "token",
    "password",
    "credential",
    "apikey",
    "keyfragment",
    "accesstoken",
    "refreshtoken",
    "sessiontoken",
)
_SENSITIVE_MESSAGE_FIELD = re.compile(
    r"(?i)\b(?:email|username|user|clerk(?:_user)?_?id|filename|file[_ ]?path|path|s3[_ ]?key|etag|"
    r"presigned[_ ]?url|prompt|messages?|content|stripe(?:_\w+)?|api[_ ]?key|key[_ ]?fragment|jwt|cookie|"
    r"authorization|secret)\b"
)
_SENSITIVE_MESSAGE_LABEL_VALUE = re.compile(
    r"(?i)\b(?:email|username|user|clerk(?:_user)?_?id|filename|file[_ ]?path|path|s3[_ ]?key|etag|"
    r"presigned[_ ]?url|prompt|messages?|content|stripe(?:_\w+)?|api[_ ]?key|key[_ ]?fragment|jwt|cookie|"
    r"authorization|secret)\b\s*(?:=|:)\s*\S+"
)
_DYNAMIC_ERROR_DETAIL = re.compile(r"(?i)\b(?:error|exception|failed|failure)\b[^:\n]{0,160}:\s*\S")
_SENSITIVE_MESSAGE_VALUES = (
    re.compile(r"(?i)\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b"),
    re.compile(r"(?i)\b(?:user|clerk|cus|pi|ch|cs|evt|sub|pm|in)_[A-Z0-9_-]+\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b"),
    re.compile(r"(?i)\bBearer\s+\S+"),
    re.compile(r"(?i)(?<!\S)\S*X-Amz-(?:Credential|Signature)\S*|https?://\S+[?&](?:token|signature)=\S*"),
    re.compile(r"(?i)\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b"),
    re.compile(r"(?i)(?<!\S)(?:/[^\s]+|s3://\S+|users/\S+)"),
    re.compile(r"(?i)\b\S+\.(?:pdf|pptx?|docx?|mp[34]|mov|wav|m4a|vtt|srt|json|md|html?)\b"),
)
_SENSITIVE_STRUCTURED_VALUES = _SENSITIVE_MESSAGE_VALUES[:6] + (
    re.compile(r"(?i)(?:^|\s)(?:/(?:private|tmp|Users|home|var|app)/\S+|s3://\S+|users/\S+)"),
    re.compile(r"(?i)^\S+\.(?:pdf|pptx?|docx?|mp[34]|mov|wav|m4a|vtt|srt)$"),
)
_DIAGNOSTIC_REDACTIONS = (
    re.compile(r"(?i)\b(?:https?|s3)://\S+"),
    *_SENSITIVE_MESSAGE_VALUES,
    _SENSITIVE_MESSAGE_LABEL_VALUE,
    re.compile(r"(?i)\b(?:token|password|credential)\s*[=:]\s*\S+"),
)
_MEDIA_DIAGNOSTIC_FIELDS = frozenset({"stderr", "probestderr"})
MEDIA_DIAGNOSTIC_LIMIT = 2000
_MISSING = object()


def media_diagnostic_tail(stderr: str | None, *paths: str) -> str:
    """Mask complete filenames, including spaces, before cutting the diagnostic tail."""
    text = stderr or ""
    names = {name for path in paths for name in (path, os.path.basename(path)) if name}
    for name in sorted(names, key=len, reverse=True):
        # The image muxer reports either the output pattern or a numbered frame.
        text = text.replace(name, "[redacted]")
        if name.endswith("tmp_%04d.jpg"):
            prefix = re.escape(name.removesuffix("%04d.jpg"))
            text = re.sub(prefix + r"\d{4,}\.jpg", "[redacted]", text)
    return text.strip()[-MEDIA_DIAGNOSTIC_LIMIT:]


def _record_value(record: logging.LogRecord, dotted: str, underscored: str, default: str) -> str:
    value = record.__dict__.get(dotted, record.__dict__.get(underscored, default))
    text = str(value)
    return text if _SAFE_EVENT_METADATA_VALUE.fullmatch(text) else default


def _normalized_field_name(field_name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", field_name.lower())


def _identifier_kind(field_name: str) -> str | None:
    normalized = _normalized_field_name(field_name)
    if normalized.endswith(("clerkid", "clerkuserid", "userid", "username", "useremail", "email")):
        return "user.id_hmac"
    if normalized.endswith(("s3key", "storagekey", "objectkey", "filepath", "filename")):
        return "storage.id_hmac"
    return None


def _is_forbidden_field(field_name: str, value: Any) -> bool:
    normalized = _normalized_field_name(field_name)
    if normalized in _AGGREGATE_TOKEN_FIELDS and isinstance(value, (int, float)) and not isinstance(value, bool):
        return False
    return any(fragment in normalized for fragment in _FORBIDDEN_FIELD_FRAGMENTS)


def _hmac_identifier(value: Any) -> str | None:
    key = os.getenv("LOG_HMAC_KEY")
    if not key:
        return None
    return hmac.new(key.encode(), str(value).encode(), hashlib.sha256).hexdigest()


def _safe_log_message(record: logging.LogRecord) -> str:
    message = record.getMessage()
    template = str(record.msg)
    arguments: tuple[object, ...]
    if isinstance(record.args, Mapping):
        arguments = tuple(record.args.values())
    elif isinstance(record.args, tuple):
        arguments = record.args
    else:
        arguments = ()
    if (
        any(isinstance(argument, BaseException) for argument in arguments)
        or message.startswith("Traceback (most recent call last):")
        or (record.args and _SENSITIVE_MESSAGE_FIELD.search(template))
        or _SENSITIVE_MESSAGE_LABEL_VALUE.search(message)
        or (record.levelno >= logging.WARNING and _DYNAMIC_ERROR_DETAIL.search(message))
        or any(pattern.search(message) for pattern in _SENSITIVE_MESSAGE_VALUES)
    ):
        return "Sensitive log details omitted"
    return message


def _safe_exception_stacktrace(traceback_object: Any) -> str:
    if traceback_object is None:
        return ""
    return "\n".join(
        f"{os.path.basename(frame.filename)}:{frame.lineno} in {frame.name}"
        for frame in traceback.extract_tb(traceback_object)
    )


def _safe_allowlisted_value(field_name: str, value: Any, *, media_event: bool) -> Any:
    normalized = _normalized_field_name(field_name)
    if normalized in {"storageidhmac", "useridhmac"} and isinstance(value, str):
        return value if _SAFE_HMAC_VALUE.fullmatch(value) else _MISSING
    if normalized in _SAFE_NUMERIC_FIELDS:
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            return value
        return _MISSING
    if media_event and normalized in _MEDIA_DIAGNOSTIC_FIELDS and isinstance(value, str):
        value = redact_share_credentials(value)
        for pattern in _DIAGNOSTIC_REDACTIONS:
            value = pattern.sub("[redacted]", value)
        return value
    if normalized == "estimated" and isinstance(value, bool):
        return value
    if normalized == "httproute" and isinstance(value, str):
        return value if _SAFE_ROUTE_VALUE.fullmatch(value) else _MISSING
    if normalized in _SAFE_TEXT_FIELDS and isinstance(value, str):
        if _SAFE_CATEGORY_VALUE.fullmatch(value) and not any(
            pattern.search(value) for pattern in _SENSITIVE_STRUCTURED_VALUES
        ):
            return value
    return _MISSING


def _sanitized_structured_fields(record: logging.LogRecord) -> dict[str, Any]:
    raw_fields: dict[str, Any] = {}
    nested_fields = record.__dict__.get("fields")
    if isinstance(nested_fields, Mapping):
        raw_fields.update({str(key): value for key, value in nested_fields.items()})

    for key, value in record.__dict__.items():
        if (
            key not in _STANDARD_LOG_RECORD_FIELDS
            and key not in _EVENT_METADATA_FIELDS
            and key not in _INTERNAL_RECORD_FIELDS
            and key != "fields"
        ):
            raw_fields[key] = value

    sanitized: dict[str, Any] = {}
    # Agent CLI stderr can include model content.
    media_event = _record_value(record, "event.domain", "event_domain", "") == "media_processing"

    def visit(fields: Mapping[str, Any], prefix: str = "") -> None:
        for raw_key, value in fields.items():
            field_name = f"{prefix}.{raw_key}" if prefix else str(raw_key)
            identifier_field = _identifier_kind(field_name)
            if identifier_field:
                identifier_hmac = _hmac_identifier(value)
                if identifier_hmac:
                    sanitized.setdefault(identifier_field, identifier_hmac)
                continue
            if _is_forbidden_field(field_name, value):
                continue
            if isinstance(value, Mapping):
                visit({str(key): child for key, child in value.items()}, field_name)
                continue
            safe_value = _safe_allowlisted_value(field_name, value, media_event=media_event)
            if safe_value is not _MISSING:
                sanitized[field_name] = safe_value

    visit(raw_fields)
    return sanitized


def _redact_share_credentials(value: Any) -> Any:
    if isinstance(value, str):
        return redact_share_credentials(value)
    if isinstance(value, tuple):
        return tuple(_redact_share_credentials(item) for item in value)
    if isinstance(value, Mapping):
        return {key: _redact_share_credentials(item) for key, item in value.items()}
    return value


class ShareTokenLogFilter(logging.Filter):
    """Redact share tokens from access log paths while preserving access log fields."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_share_credentials(record.msg)
        record.args = _redact_share_credentials(record.args)
        return True


def configure_uvicorn_access_log_filter() -> None:
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(item, ShareTokenLogFilter) for item in access_logger.filters):
        access_logger.addFilter(ShareTokenLogFilter())


class SanitizingLogFilter(logging.Filter):
    """Remove sensitive message and exception payloads before any handler observes them."""

    def filter(self, record: logging.LogRecord) -> bool:
        safe_message = _safe_log_message(record)
        if safe_message != record.getMessage():
            record.msg = safe_message
            record.args = ()

        safe_fields = _sanitized_structured_fields(record)
        for key in tuple(record.__dict__):
            if (
                key not in _STANDARD_LOG_RECORD_FIELDS
                and key not in _EVENT_METADATA_FIELDS
                and key not in _INTERNAL_RECORD_FIELDS
                and key != "fields"
            ):
                del record.__dict__[key]
        record.__dict__["fields"] = safe_fields

        metadata_defaults = {
            "event.domain": "lifecycle",
            "event_domain": "lifecycle",
            "event.action": "log",
            "event_action": "log",
            "event.outcome": "failure" if record.levelno >= logging.ERROR else "unknown",
            "event_outcome": "failure" if record.levelno >= logging.ERROR else "unknown",
            "trace_id": "",
            "span_id": "",
            "request_id": "",
        }
        for field_name, default in metadata_defaults.items():
            if field_name in record.__dict__:
                value = str(record.__dict__[field_name])
                record.__dict__[field_name] = value if _SAFE_EVENT_METADATA_VALUE.fullmatch(value) else default

        record.stack_info = None

        if record.exc_info:
            exception_type, _, traceback_object = record.exc_info
            record.__dict__["_structured_exception_type"] = exception_type.__name__ if exception_type else "unknown"
            record.__dict__["_structured_exception_stacktrace"] = _safe_exception_stacktrace(traceback_object)
            record.exc_info = None
            record.exc_text = None

        return True


class StructuredJsonFormatter(logging.Formatter):
    """Format standard-library log records as one stable JSON event."""

    def format(self, record: logging.LogRecord) -> str:
        event = {
            "event_id": str(uuid4()),
            "_time": datetime.fromtimestamp(record.created, UTC).isoformat().replace("+00:00", "Z"),
            "level": record.levelname.lower(),
            "service.name": os.getenv("OTEL_SERVICE_NAME", "skiplec-backend"),
            "service.version": os.getenv("OTEL_SERVICE_VERSION", os.getenv("SENTRY_RELEASE", "unknown")),
            "deployment.environment": os.getenv("DEPLOYMENT_ENVIRONMENT", os.getenv("ENV", "unknown")),
            "cloud.region": os.getenv("AWS_REGION", os.getenv("AWS_DEFAULT_REGION", "unknown")),
            "event.domain": _record_value(record, "event.domain", "event_domain", "lifecycle"),
            "event.action": _record_value(record, "event.action", "event_action", "log"),
            "event.outcome": _record_value(
                record,
                "event.outcome",
                "event_outcome",
                "failure" if record.levelno >= logging.ERROR else "unknown",
            ),
            "trace_id": _record_value(record, "trace_id", "trace_id", ""),
            "span_id": _record_value(record, "span_id", "span_id", ""),
            "request_id": _record_value(record, "request_id", "request_id", ""),
            "message": _safe_log_message(record),
        }
        for field_name, value in _sanitized_structured_fields(record).items():
            if field_name not in event:
                event[field_name] = value
        exception_type_name = record.__dict__.get("_structured_exception_type")
        exception_stacktrace = record.__dict__.get("_structured_exception_stacktrace")
        if exception_type_name:
            event["exception.type"] = str(exception_type_name)
            event["exception.message"] = "Exception details omitted"
            event["exception.stacktrace"] = str(exception_stacktrace or "")
        elif record.exc_info:
            exception_type, _, traceback_object = record.exc_info
            event["exception.type"] = exception_type.__name__ if exception_type else "unknown"
            event["exception.message"] = "Exception details omitted"
            event["exception.stacktrace"] = _safe_exception_stacktrace(traceback_object)
        return json.dumps(event, ensure_ascii=False, separators=(",", ":"))
