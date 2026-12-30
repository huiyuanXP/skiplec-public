"""RDS Data API persistence primitive."""

import json
import re
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, contextmanager, nullcontext
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, TypeVar

from botocore.exceptions import ClientError

_UUID_STRING = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_Result = TypeVar("_Result")
_COLD_RESUME_DELAYS = (1.0, 2.0)
_COLD_RESUME_ERRORS = {
    "DatabaseResuming",
    "DatabaseResumingException",
    "DatabaseUnavailable",
    "DatabaseUnavailableException",
}


class DataApiError(RuntimeError):
    """A sanitized RDS Data API failure safe to expose to application logs."""


class DataApiUnavailableError(DataApiError):
    """The database did not become available within the bounded retry window."""


class DataApiStatementTimeoutError(DataApiError):
    """A statement exceeded the RDS Data API timeout."""


class DataApiResponseTooLargeError(DataApiError):
    """A statement result exceeded the RDS Data API response limit."""


def _domain_error(error: ClientError) -> DataApiError:
    details = error.response.get("Error", {})
    code = details.get("Code", "")
    message = str(details.get("Message", "")).lower()
    if code in {"StatementTimeout", "StatementTimeoutException"} or "lock timeout" in message:
        return DataApiStatementTimeoutError("RDS Data API statement timed out")
    if code in {"ResponseTooLarge", "ResponseTooLargeException", "ResultSetSizeLimitExceededException"} or (
        code in {"BadRequestException", "UnsupportedResultException"}
        and any(marker in message for marker in ("1 mb", "1 mib", "response size", "size limit", "too large"))
    ):
        return DataApiResponseTooLargeError("RDS Data API response exceeded the 1 MiB limit")
    return DataApiError("RDS Data API request failed")


def _encode_parameter(name: str, value: Any) -> dict[str, Any]:
    parameter: dict[str, Any] = {"name": name}
    if value is None:
        parameter["value"] = {"isNull": True}
    elif isinstance(value, str):
        parameter["value"] = {"stringValue": value}
        if _UUID_STRING.fullmatch(value):
            parameter["typeHint"] = "UUID"
    elif isinstance(value, bool):
        parameter["value"] = {"booleanValue": value}
    elif isinstance(value, int):
        parameter["value"] = {"longValue": value}
    elif isinstance(value, Decimal):
        parameter.update(value={"stringValue": str(value)}, typeHint="DECIMAL")
    elif isinstance(value, datetime):
        encoded_datetime = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        parameter.update(value={"stringValue": encoded_datetime.isoformat()}, typeHint="TIMESTAMPTZ")
    elif isinstance(value, (dict, list)):
        try:
            encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError):
            raise TypeError("Unsupported JSON parameter value") from None
        parameter.update(value={"stringValue": encoded}, typeHint="JSON")
    elif isinstance(value, float):
        parameter["value"] = {"doubleValue": value}
    else:
        raise TypeError(f"Unsupported Data API parameter type: {type(value).__name__}")
    return parameter


def _encode_parameters(parameters: Mapping[str, Any] | None) -> list[dict[str, Any]]:
    return [_encode_parameter(name, value) for name, value in (parameters or {}).items()]


def _decode_array(value: Mapping[str, Any]) -> list[Any]:
    for key in ("stringValues", "longValues", "doubleValues", "booleanValues"):
        if key in value:
            return list(value[key])
    if "arrayValues" in value:
        return [_decode_array(item) for item in value["arrayValues"]]
    return []


def _decode_field(field: Mapping[str, Any]) -> Any:
    if field.get("isNull"):
        return None
    for key in ("stringValue", "longValue", "doubleValue", "booleanValue", "blobValue"):
        if key in field:
            return field[key]
    if "arrayValue" in field:
        return _decode_array(field["arrayValue"])
    raise DataApiError("RDS Data API returned an unsupported field")


def _column_name(column: Mapping[str, Any]) -> str:
    name = column.get("label") or column.get("name")
    if not isinstance(name, str) or not name:
        raise DataApiError("RDS Data API returned unnamed result metadata")
    return name


def _decode_records(response: Mapping[str, Any]) -> list[dict[str, Any]]:
    names = [_column_name(column) for column in response.get("columnMetadata", [])]
    try:
        return [
            {name: _decode_field(field) for name, field in zip(names, record, strict=True)}
            for record in response.get("records", [])
        ]
    except ValueError:
        raise DataApiError("RDS Data API returned inconsistent row metadata") from None


class DataApiTransaction:
    """Execute statements inside one hidden RDS Data API transaction."""

    def __init__(self, database: "DataApiDatabase", transaction_id: str) -> None:
        self._database = database
        self._transaction_id = transaction_id

    def execute(self, sql: str, parameters: Mapping[str, Any] | None = None) -> int:
        response = self._database._call(
            self._database._client.execute_statement,
            **self._database._statement_context,
            transactionId=self._transaction_id,
            sql=sql,
            parameters=_encode_parameters(parameters),
        )
        return response.get("numberOfRecordsUpdated", 0)

    def query(self, sql: str, parameters: Mapping[str, Any] | None = None) -> list[dict[str, Any]]:
        response = self._database._call(
            self._database._client.execute_statement,
            **self._database._statement_context,
            transactionId=self._transaction_id,
            sql=sql,
            parameters=_encode_parameters(parameters),
            includeResultMetadata=True,
        )
        return _decode_records(response)


class DataApiDatabase:
    """Hide RDS Data API transaction plumbing behind a small interface."""

    def __init__(
        self,
        client: Any,
        *,
        resource_arn: str,
        secret_arn: str,
        database: str,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._client = client
        self._sleep = sleep
        self._clock = clock
        self._transaction_context = {
            "resourceArn": resource_arn,
            "secretArn": secret_arn,
        }
        self._statement_context = {
            **self._transaction_context,
            "database": database,
        }

    def _call(self, operation: Callable[..., _Result], **kwargs: Any) -> _Result:
        for attempt in range(len(_COLD_RESUME_DELAYS) + 1):
            try:
                return operation(**kwargs)
            except ClientError as error:
                code = error.response.get("Error", {}).get("Code", "")
                if code not in _COLD_RESUME_ERRORS:
                    raise _domain_error(error) from None
                if attempt == len(_COLD_RESUME_DELAYS):
                    raise DataApiUnavailableError(
                        "RDS Data API database remained unavailable after retries"
                    ) from None
                self._sleep(_COLD_RESUME_DELAYS[attempt])
        raise AssertionError("unreachable")

    def wait_until_available(self, *, timeout: float) -> None:
        """Wait for a paused database to resume, for background jobs.

        The caller sets the limit in seconds; the last query and its retries may run past it.
        """
        deadline = self._clock() + timeout
        while True:
            try:
                self.query("SELECT 1")
                return
            except DataApiUnavailableError:
                # The retry delays inside query pace this loop.
                if self._clock() >= deadline:
                    raise DataApiUnavailableError(
                        f"Aurora did not resume within {timeout:.0f} seconds"
                    ) from None

    def query(self, sql: str, parameters: Mapping[str, Any] | None = None) -> list[dict[str, Any]]:
        """Run one read statement without an explicit transaction (single API call)."""
        response = self._call(
            self._client.execute_statement,
            **self._statement_context,
            sql=sql,
            parameters=_encode_parameters(parameters),
            includeResultMetadata=True,
        )
        return _decode_records(response)

    def execute(self, sql: str, parameters: Mapping[str, Any] | None = None) -> int:
        """Run one auto-committing statement without an explicit transaction."""
        response = self._call(
            self._client.execute_statement,
            **self._statement_context,
            sql=sql,
            parameters=_encode_parameters(parameters),
        )
        return int(response.get("numberOfRecordsUpdated", 0))

    @contextmanager
    def transaction(self) -> Iterator[DataApiTransaction]:
        response = self._call(self._client.begin_transaction, **self._statement_context)
        transaction_id = response["transactionId"]
        try:
            yield DataApiTransaction(self, transaction_id)
        except BaseException:
            self._call(
                self._client.rollback_transaction,
                **self._transaction_context,
                transactionId=transaction_id,
            )
            raise
        else:
            self._call(
                self._client.commit_transaction,
                **self._transaction_context,
                transactionId=transaction_id,
            )


def joined_transaction(
    transaction: DataApiTransaction | None, database: Callable[[], DataApiDatabase]
) -> AbstractContextManager[DataApiTransaction]:
    """`transaction` itself, whose owner commits, or a new one that commits when the block ends."""
    return nullcontext(transaction) if transaction is not None else database().transaction()
