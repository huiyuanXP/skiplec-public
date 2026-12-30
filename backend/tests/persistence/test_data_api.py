"""Behavioral tests for the RDS Data API persistence seam."""

from decimal import Decimal
from unittest.mock import MagicMock, call
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError

from app.persistence.data_api import (
    DataApiDatabase,
    DataApiError,
    DataApiResponseTooLargeError,
    DataApiStatementTimeoutError,
    DataApiUnavailableError,
)

RESOURCE_ARN = "arn:aws:rds:ap-southeast-1:123456789012:cluster:test"
SECRET_ARN = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:test"


def aws_error(code: str, message: str = "AWS failure") -> ClientError:
    return ClientError(
        {"Error": {"Code": code, "Message": message}},
        operation_name="ExecuteStatement",
    )


def test_successful_transaction_commits_after_execute():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.return_value = {"numberOfRecordsUpdated": 1}
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )

    with database.transaction() as transaction:
        affected = transaction.execute("UPDATE accounts SET active = true")

    assert affected == 1
    assert client.method_calls == [
        call.begin_transaction(
            resourceArn=RESOURCE_ARN,
            secretArn=SECRET_ARN,
            database="skiplec",
        ),
        call.execute_statement(
            resourceArn=RESOURCE_ARN,
            secretArn=SECRET_ARN,
            database="skiplec",
            transactionId="tx-123",
            sql="UPDATE accounts SET active = true",
            parameters=[],
        ),
        call.commit_transaction(
            resourceArn=RESOURCE_ARN,
            secretArn=SECRET_ARN,
            transactionId="tx-123",
        ),
    ]


def test_failed_transaction_rolls_back_without_commit():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )

    with pytest.raises(RuntimeError, match="repository failed"):
        with database.transaction() as transaction:
            transaction.execute("UPDATE accounts SET active = false")
            raise RuntimeError("repository failed")

    client.rollback_transaction.assert_called_once_with(
        resourceArn=RESOURCE_ARN,
        secretArn=SECRET_ARN,
        transactionId="tx-123",
    )
    client.commit_transaction.assert_not_called()


@pytest.mark.parametrize(
    "error_code",
    ["DatabaseResumingException", "DatabaseUnavailableException"],
)
def test_cold_database_errors_retry_with_injected_sleep(error_code):
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.side_effect = [
        aws_error(error_code),
        aws_error(error_code),
        {"numberOfRecordsUpdated": 1},
    ]
    sleeps = []
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=sleeps.append,
    )

    with database.transaction() as transaction:
        affected = transaction.execute("UPDATE accounts SET active = true")

    assert affected == 1
    assert client.execute_statement.call_count == 3
    assert sleeps == [1.0, 2.0]


def test_cold_database_retry_is_bounded_and_sanitized():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.side_effect = aws_error(
        "DatabaseUnavailableException",
        f"failed secret={SECRET_ARN} password=do-not-leak",
    )
    sleeps = []
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=sleeps.append,
    )

    with pytest.raises(DataApiUnavailableError) as exc_info:
        with database.transaction() as transaction:
            transaction.execute(
                "UPDATE accounts SET password = :password",
                {"password": "do-not-leak"},
            )

    assert client.execute_statement.call_count == 3
    assert sleeps == [1.0, 2.0]
    assert "do-not-leak" not in str(exc_info.value)
    assert SECRET_ARN not in str(exc_info.value)
    client.rollback_transaction.assert_called_once()
    client.commit_transaction.assert_not_called()


class FakeClock:
    """A clock that only sleeping moves forward."""

    def __init__(self) -> None:
        self.now = 100.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


def test_wait_until_available_outlasts_the_short_retry_window():
    client = MagicMock()
    client.execute_statement.side_effect = [
        *[aws_error("DatabaseResumingException") for _ in range(7)],
        {"columnMetadata": [{"name": "?column?"}], "records": [[{"longValue": 1}]]},
    ]
    clock = FakeClock()
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=clock.sleep,
        clock=clock,
    )

    database.wait_until_available(timeout=60)

    assert client.execute_statement.call_count == 8
    assert clock.sleeps == [1.0, 2.0, 1.0, 2.0, 1.0]


def test_wait_until_available_stops_at_the_timeout():
    client = MagicMock()
    client.execute_statement.side_effect = aws_error("DatabaseResumingException")
    clock = FakeClock()
    started = clock.now
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=clock.sleep,
        clock=clock,
    )

    with pytest.raises(DataApiUnavailableError, match="did not resume within 10 seconds"):
        database.wait_until_available(timeout=10)

    assert 10 <= clock.now - started <= 13


def test_wait_until_available_raises_other_errors_at_once():
    client = MagicMock()
    client.execute_statement.side_effect = aws_error("AccessDeniedException")
    clock = FakeClock()
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=clock.sleep,
        clock=clock,
    )

    with pytest.raises(DataApiError) as exc_info:
        database.wait_until_available(timeout=60)

    assert not isinstance(exc_info.value, DataApiUnavailableError)
    assert client.execute_statement.call_count == 1
    assert clock.sleeps == []


@pytest.mark.parametrize(
    ("error_code", "aws_message", "error_type", "domain_message"),
    [
        (
            "StatementTimeoutException",
            f"timed out password=do-not-leak secret={SECRET_ARN}",
            DataApiStatementTimeoutError,
            "RDS Data API statement timed out",
        ),
        (
            "DatabaseErrorException",
            f"ERROR: canceling statement due to lock timeout; secret={SECRET_ARN}",
            DataApiStatementTimeoutError,
            "RDS Data API statement timed out",
        ),
        (
            "BadRequestException",
            f"Database response exceeded size limit of 1 MB; secret={SECRET_ARN}",
            DataApiResponseTooLargeError,
            "RDS Data API response exceeded the 1 MiB limit",
        ),
    ],
)
def test_statement_limits_raise_explicit_domain_errors_without_retry(
    error_code,
    aws_message,
    error_type,
    domain_message,
):
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.side_effect = aws_error(error_code, aws_message)
    sleeps = []
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
        sleep=sleeps.append,
    )

    with pytest.raises(error_type) as exc_info:
        with database.transaction() as transaction:
            transaction.execute(
                "SELECT * FROM accounts WHERE password = :password",
                {"password": "do-not-leak"},
            )

    assert str(exc_info.value) == domain_message
    assert client.execute_statement.call_count == 1
    assert sleeps == []
    client.rollback_transaction.assert_called_once()
    client.commit_transaction.assert_not_called()


def test_execute_encodes_representative_python_parameters():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.return_value = {"numberOfRecordsUpdated": 1}
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )

    with database.transaction() as transaction:
        transaction.execute(
            "INSERT INTO accounts VALUES (:missing, :name, :count, :credit, :active, :metadata)",
            {
                "missing": None,
                "name": "Ada",
                "count": 7,
                "credit": Decimal("12.30"),
                "active": True,
                "metadata": {"role": "student", "flags": [1, True]},
            },
        )

    assert client.execute_statement.call_args_list[0].kwargs["parameters"] == [
        {"name": "missing", "value": {"isNull": True}},
        {"name": "name", "value": {"stringValue": "Ada"}},
        {"name": "count", "value": {"longValue": 7}},
        {
            "name": "credit",
            "value": {"stringValue": "12.30"},
            "typeHint": "DECIMAL",
        },
        {"name": "active", "value": {"booleanValue": True}},
        {
            "name": "metadata",
            "value": {"stringValue": '{"role":"student","flags":[1,true]}'},
            "typeHint": "JSON",
        },
    ]



def test_execute_encodes_uuid_strings_with_uuid_type_hint():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.return_value = {"numberOfRecordsUpdated": 1}
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )
    account_id = str(uuid4())

    with database.transaction() as transaction:
        transaction.execute(
            "INSERT INTO users (id) VALUES (:id)",
            {"id": account_id},
        )

    assert client.execute_statement.call_args_list[0].kwargs["parameters"] == [
        {
            "name": "id",
            "value": {"stringValue": account_id},
            "typeHint": "UUID",
        }
    ]


def test_query_decodes_aws_typed_fields_into_named_rows():
    client = MagicMock()
    client.begin_transaction.return_value = {"transactionId": "tx-123"}
    client.execute_statement.return_value = {
        "columnMetadata": [
            {"name": "id", "label": "account_id"},
            {"name": "name"},
            {"name": "active"},
            {"name": "score"},
            {"name": "nickname"},
            {"name": "avatar"},
            {"name": "tags"},
        ],
        "records": [
            [
                {"longValue": 7},
                {"stringValue": "Ada"},
                {"booleanValue": True},
                {"doubleValue": 9.5},
                {"isNull": True},
                {"blobValue": b"image"},
                {"arrayValue": {"stringValues": ["student", "beta"]}},
            ]
        ],
    }
    database = DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )

    with database.transaction() as transaction:
        rows = transaction.query("SELECT * FROM accounts WHERE id = :id", {"id": 7})

    assert rows == [
        {
            "account_id": 7,
            "name": "Ada",
            "active": True,
            "score": 9.5,
            "nickname": None,
            "avatar": b"image",
            "tags": ["student", "beta"],
        }
    ]
    assert client.execute_statement.call_args_list[0].kwargs == {
        "resourceArn": RESOURCE_ARN,
        "secretArn": SECRET_ARN,
        "database": "skiplec",
        "transactionId": "tx-123",
        "sql": "SELECT * FROM accounts WHERE id = :id",
        "parameters": [{"name": "id", "value": {"longValue": 7}}],
        "includeResultMetadata": True,
    }
