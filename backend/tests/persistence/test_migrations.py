"""Behavioral tests for the explicit Data API migration runner."""

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

from app.persistence.data_api import (
    DataApiDatabase,
    DataApiResponseTooLargeError,
    DataApiStatementTimeoutError,
)
from app.persistence.migrations import MigrationDriftError, MigrationError, apply_migrations

RESOURCE_ARN = "arn:aws:rds:ap-southeast-1:123456789012:cluster:test"
SECRET_ARN = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:test"
SQL_PATH = Path(__file__).parents[2] / "app" / "persistence" / "sql" / "0001_staging.sql"


AUTH_SQL_PATH = Path(__file__).parents[2] / "app" / "persistence" / "sql" / "0002_auth_accounts.sql"


SQL_DIRECTORY = SQL_PATH.parent


NEGATIVE_BALANCE_SQL_PATH = SQL_DIRECTORY / "0009_allow_negative_token_balance.sql"


def _database(client: MagicMock) -> DataApiDatabase:
    client.begin_transaction.return_value = {"transactionId": "tx-migration"}
    return DataApiDatabase(
        client,
        resource_arn=RESOURCE_ARN,
        secret_arn=SECRET_ARN,
        database="skiplec",
    )


def _empty_applied_migrations_response() -> dict[str, object]:
    return {
        "columnMetadata": [
            {"name": "version"},
            {"name": "name"},
            {"name": "checksum"},
        ],
        "records": [],
    }


def _aws_error(code: str, message: str) -> ClientError:
    return ClientError(
        {"Error": {"Code": code, "Message": message}},
        operation_name="ExecuteStatement",
    )


def _recorded_response(*migrations: tuple[str, str, str]) -> dict[str, object]:
    return {
        "columnMetadata": [
            {"name": "version"},
            {"name": "name"},
            {"name": "checksum"},
        ],
        "records": [
            [
                {"stringValue": version},
                {"stringValue": name},
                {"stringValue": checksum},
            ]
            for version, name, checksum in migrations
        ],
    }


def _recorded_parameters(client: MagicMock) -> tuple[tuple[str, str, str], ...]:
    insert_calls = (
        call
        for call in client.execute_statement.call_args_list
        if "INSERT INTO schema_migrations" in call.kwargs["sql"]
    )
    recorded = []
    for insert_call in insert_calls:
        parameters = {
            parameter["name"]: parameter["value"]["stringValue"]
            for parameter in insert_call.kwargs["parameters"]
        }
        recorded.append((parameters["version"], parameters["name"], parameters["checksum"]))
    return tuple(recorded)


def _packaged_versions() -> tuple[str, ...]:
    return tuple(path.name.split("_", 1)[0] for path in sorted(SQL_DIRECTORY.glob("*.sql")))


def test_pending_schema_migration_runs_under_one_locking_transaction() -> None:
    client = MagicMock()

    def execute_statement(**kwargs):
        if "SELECT version, name, checksum" in kwargs["sql"]:
            return _empty_applied_migrations_response()
        return {"numberOfRecordsUpdated": 1}

    client.execute_statement.side_effect = execute_statement

    applied = apply_migrations(_database(client))

    assert applied == _packaged_versions()
    assert applied == tuple(sorted(applied))
    statements = [call.kwargs["sql"] for call in client.execute_statement.call_args_list]
    assert "pg_advisory_xact_lock" in statements[0]
    assert "CREATE TABLE IF NOT EXISTS schema_migrations" in statements[1]
    assert "SELECT version, name, checksum" in statements[2]
    migration_sql = "\n".join(statements[3:])
    for table in (
        "users",
        "token_transactions",
        "processed_stripe_events",
        "runtime_tasks",
        "legacy_recovery_claims",
        "legacy_paid_token_carryover",
    ):
        assert f"CREATE TABLE IF NOT EXISTS {table}" in migration_sql
    assert sum("INSERT INTO schema_migrations" in statement for statement in statements) == len(applied)
    assert all(call.kwargs["transactionId"] == "tx-migration" for call in client.execute_statement.call_args_list)
    client.commit_transaction.assert_called_once()
    client.rollback_transaction.assert_not_called()


def test_second_run_with_matching_checksum_is_a_no_op() -> None:
    first_client = MagicMock()

    def first_execute_statement(**kwargs):
        if "SELECT version, name, checksum" in kwargs["sql"]:
            return _empty_applied_migrations_response()
        return {"numberOfRecordsUpdated": 1}

    first_client.execute_statement.side_effect = first_execute_statement
    assert apply_migrations(_database(first_client)) == _packaged_versions()
    recorded = _recorded_parameters(first_client)

    second_client = MagicMock()

    def second_execute_statement(**kwargs):
        if "SELECT version, name, checksum" in kwargs["sql"]:
            return _recorded_response(*recorded)
        return {"numberOfRecordsUpdated": 1}

    second_client.execute_statement.side_effect = second_execute_statement

    assert apply_migrations(_database(second_client)) == ()
    statements = [call.kwargs["sql"] for call in second_client.execute_statement.call_args_list]
    assert len(statements) == 3
    assert all("INSERT INTO schema_migrations" not in statement for statement in statements)
    assert all("CREATE TABLE IF NOT EXISTS users" not in statement for statement in statements)
    second_client.commit_transaction.assert_called_once()
    second_client.rollback_transaction.assert_not_called()


@pytest.mark.parametrize(
    ("error", "expected_type"),
    [
        (
            _aws_error(
                "StatementTimeoutException",
                f"timed out secret={SECRET_ARN} password=do-not-leak",
            ),
            DataApiStatementTimeoutError,
        ),
        (
            _aws_error(
                "BadRequestException",
                f"response exceeded size limit of 1 MB secret={SECRET_ARN}",
            ),
            DataApiResponseTooLargeError,
        ),
    ],
)
def test_data_api_limits_abort_the_migration_and_roll_back(error, expected_type) -> None:
    client = MagicMock()

    def execute_statement(**kwargs):
        if "SELECT version, name, checksum" in kwargs["sql"]:
            return _empty_applied_migrations_response()
        if "CREATE TABLE IF NOT EXISTS users" in kwargs["sql"]:
            raise error
        return {"numberOfRecordsUpdated": 1}

    client.execute_statement.side_effect = execute_statement

    with pytest.raises(expected_type) as exc_info:
        apply_migrations(_database(client))

    assert SECRET_ARN not in str(exc_info.value)
    assert "do-not-leak" not in str(exc_info.value)
    assert all(
        "INSERT INTO schema_migrations" not in call.kwargs["sql"]
        for call in client.execute_statement.call_args_list
    )
    client.rollback_transaction.assert_called_once()
    client.commit_transaction.assert_not_called()


def test_checksum_drift_aborts_before_schema_statements() -> None:
    client = MagicMock()

    def execute_statement(**kwargs):
        if "SELECT version, name, checksum" in kwargs["sql"]:
            return _recorded_response(("0001", "staging", "0" * 64))
        return {"numberOfRecordsUpdated": 1}

    client.execute_statement.side_effect = execute_statement

    with pytest.raises(MigrationDriftError, match="differs from the recorded version"):
        apply_migrations(_database(client))

    statements = [call.kwargs["sql"] for call in client.execute_statement.call_args_list]
    assert all("CREATE TABLE IF NOT EXISTS users" not in statement for statement in statements)
    client.rollback_transaction.assert_called_once()
    client.commit_transaction.assert_not_called()


def test_unsafe_migration_filename_is_rejected_before_connecting(tmp_path, monkeypatch) -> None:
    unsafe = tmp_path / "0001_staging;drop.sql"
    unsafe.write_text("-- skiplec:statement\nSELECT 1;\n", encoding="utf-8")
    monkeypatch.setattr("app.persistence.migrations._SQL_DIRECTORY", tmp_path)
    client = MagicMock()

    with pytest.raises(MigrationError, match="invalid filename"):
        apply_migrations(_database(client))

    client.begin_transaction.assert_not_called()


def test_staging_schema_encodes_identity_ledgers_and_no_legacy_imports() -> None:
    source = SQL_PATH.read_text(encoding="utf-8")
    for table in (
        "users",
        "token_transactions",
        "processed_stripe_events",
        "runtime_tasks",
        "legacy_recovery_claims",
        "legacy_paid_token_carryover",
    ):
        assert f"CREATE TABLE IF NOT EXISTS {table}" in source
    for contract in (
        "UNIQUE (clerk_issuer, clerk_subject)",
        "verified_email_normalized = lower(btrim(verified_email_normalized))",
        "storage_owner_key TEXT NOT NULL UNIQUE",
        "grant_key TEXT UNIQUE",
        "UNIQUE (provider, event_id)",
    ):
        assert contract in source
    lowered = source.lower()
    assert "insert into users" not in lowered
    assert "copy " not in lowered
    assert "auth_users" not in lowered
    assert "task_jobs" not in lowered


def test_auth_account_migration_adds_setup_and_role_constraints() -> None:
    assert AUTH_SQL_PATH.exists(), "auth account changes must append migration 0002"
    source = AUTH_SQL_PATH.read_text(encoding="utf-8")
    for contract in (
        "ADD COLUMN display_name TEXT",
        "ADD COLUMN role TEXT NOT NULL DEFAULT 'user'",
        "ADD COLUMN setup_completed_at TIMESTAMPTZ",
        "role IN ('user', 'admin')",
        "setup_completed_at IS NULL AND display_name IS NULL",
        "setup_completed_at IS NOT NULL",
        "display_name = btrim(display_name)",
        "char_length(display_name) BETWEEN 1 AND 64",
    ):
        assert contract in source
    assert "DROP " not in source.upper()


def test_negative_balance_migration_removes_initial_users_balance_check() -> None:
    assert NEGATIVE_BALANCE_SQL_PATH.exists(), "negative balances need an append-only migration"
    source = NEGATIVE_BALANCE_SQL_PATH.read_text(encoding="utf-8")

    assert "-- skiplec:statement" in source
    assert "ALTER TABLE users DROP CONSTRAINT IF EXISTS users_balance_check;" in source
    assert "DROP TABLE" not in source.upper()
