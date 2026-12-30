"""Platform provider row contract on the Data API runtime.

``app.persistence.platform_provider_config`` holds the SQL that runs against
Aurora through the RDS Data API. These tests run the repository's own code path
against the test Postgres through a DBAPI-backed Data API client: clearing the
base URL can never leave the stored key behind, and a concurrent first insert is
re-read before an omitted key is reused.
"""

import json
import threading
import time
from datetime import datetime
from unittest.mock import patch

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.persistence import platform_provider_config as ppc

pytestmark = pytest.mark.skipif(
    engine.dialect.name != "postgresql",
    reason="the Data API statements target Postgres JSONB and TIMESTAMPTZ",
)


class PgDataApiClient:
    """Translate Data API calls into DBAPI statements on one connection."""

    def __init__(self, connection):
        self._connection = connection

    def begin_transaction(self, **kwargs):
        return {"transactionId": "test-transaction"}

    def commit_transaction(self, transactionId=None, **kwargs):
        self._connection.commit()

    def rollback_transaction(self, transactionId=None, **kwargs):
        self._connection.rollback()

    @staticmethod
    def _parameters(parameters):
        converted = {}
        for parameter in parameters or []:
            value = parameter["value"]
            if "isNull" in value:
                converted[parameter["name"]] = None
            else:
                converted[parameter["name"]] = next(iter(value.values()))
        return converted

    def execute_statement(
        self, sql, parameters=None, transactionId=None, includeResultMetadata=False, **kwargs
    ):
        rendered = sql
        for name in sorted(self._parameters(parameters), key=len, reverse=True):
            rendered = rendered.replace(f":{name}", f"%({name})s")
        cursor = self._connection.cursor()
        cursor.execute(rendered, self._parameters(parameters))
        if cursor.description is None:
            return {"numberOfRecordsUpdated": cursor.rowcount}
        names = [column[0] for column in cursor.description]
        records = []
        for row in cursor.fetchall():
            fields = []
            for value in row:
                if value is None:
                    fields.append({"isNull": True})
                elif isinstance(value, bool):
                    fields.append({"booleanValue": value})
                elif isinstance(value, int):
                    fields.append({"longValue": value})
                elif isinstance(value, (dict, list)):
                    fields.append({"stringValue": json.dumps(value)})
                elif isinstance(value, datetime):
                    fields.append({"stringValue": value.isoformat()})
                else:
                    fields.append({"stringValue": str(value)})
            records.append(fields)
        cursor.close()
        return {
            "columnMetadata": [{"name": name} for name in names],
            "records": records,
        }


def _data_api_database(connection):
    return ppc.DataApiDatabase(
        PgDataApiClient(connection), resource_arn="arn", secret_arn="arn", database="db"
    )


def _upsert(connection, **overrides):
    body = {
        "driver": "openai_chat",
        "base_url": "https://origin-a.invalid/v1",
        "models_url": "",
        "api_key": "stored-key-0001",
        "default_model": "",
        "model_ids": ["first"],
    }
    body.update(overrides)
    with patch.object(ppc, "_database", return_value=_data_api_database(connection)):
        return ppc.upsert_platform_config(**body)


def _stored_row():
    with engine.begin() as connection:
        row = connection.execute(
            text("SELECT driver, base_url, api_key, default_model FROM platform_provider_config WHERE id = 1")
        ).fetchone()
    return tuple(row) if row else None


def _clear_row():
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM platform_provider_config WHERE id = 1"))


@pytest.fixture(autouse=True)
def clean_platform_row():
    _clear_row()
    yield
    _clear_row()


def test_clearing_the_base_url_requires_an_explicit_key_decision():
    """The saved key follows the saved origin: omitting the key while clearing the
    base URL is rejected, and clearing the key explicitly unconfigures the row."""
    import app.llm.endpoint_config_service as pcs

    def binding_check(stored_url, stored_key, new_url):
        return pcs._enforce_key_binding(stored_url, stored_key, new_url, None)

    with engine.raw_connection() as connection:
        _upsert(connection)

        with pytest.raises(ValueError, match="same base URL origin"):
            _upsert(
                connection,
                base_url="",
                api_key=None,
                on_stored_row=lambda stored_url, stored_key: binding_check(stored_url, stored_key, ""),
            )

        updated = _upsert(connection, base_url="", api_key="")

    assert updated.api_key == "" and updated.base_url == ""
    assert _stored_row() == ("openai_chat", "", "", "")


def test_max_output_tokens_round_trips_and_keeps_the_stored_value():
    with engine.raw_connection() as connection:
        saved = _upsert(connection, max_output_tokens=2048)
        kept = _upsert(connection)

    assert saved.max_output_tokens == 2048
    assert kept.max_output_tokens == 2048


def test_concurrent_first_insert_rechecks_the_stored_row_before_reusing_the_key():
    """Transaction A inserts the row and stays uncommitted; transaction B's omitted
    key is validated against A's committed row, so the cross-origin save is rejected."""
    insert_sql = (
        "INSERT INTO platform_provider_config "
        "(id, driver, base_url, models_url, api_key, default_model, model_ids, updated_at) "
        "VALUES (1, 'openai_chat', 'https://origin-a.invalid/v1', '', 'stored-key-0001', '', "
        "'[\"first\"]'::jsonb, CURRENT_TIMESTAMP)"
    )

    import app.llm.endpoint_config_service as pcs

    held = engine.raw_connection()
    held.cursor().execute(insert_sql)  # Uncommitted: invisible to the second writer.

    outcome = {}

    def second_writer():
        try:
            with engine.raw_connection() as connection:
                _upsert(
                    connection,
                    base_url="https://origin-b.invalid/v1",
                    api_key=None,
                    on_stored_row=lambda stored_url, stored_key: pcs._enforce_key_binding(
                        stored_url, stored_key, "https://origin-b.invalid/v1", None
                    ),
                )
            outcome["status"] = "saved"
        except ValueError as exc:
            outcome["status"] = "rejected"
            outcome["detail"] = str(exc)
        except Exception as exc:  # noqa: BLE001 - surfaced through the assertion
            outcome["status"] = "error"
            outcome["detail"] = repr(exc)

    worker = threading.Thread(target=second_writer)
    worker.start()
    time.sleep(0.3)  # The second writer is now blocked on the first insert's row lock.
    held.commit()
    held.close()
    worker.join(timeout=15)

    assert outcome["status"] == "rejected", outcome
    assert "same base URL origin" in outcome["detail"]
    assert _stored_row() == ("openai_chat", "https://origin-a.invalid/v1", "stored-key-0001", "")
