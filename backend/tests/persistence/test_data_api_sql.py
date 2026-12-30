"""Contract tests for SQL sent through the RDS Data API."""

import re

import pytest

from app.persistence import chat, platform_provider_config, task_jobs, token_ledger


@pytest.mark.parametrize(
    ("name", "sql", "parameter", "sql_type"),
    [
        ("token metadata", token_ledger._INSERT_TRANSACTION_SQL, "metadata", "jsonb"),
        ("chat metadata", chat._INSERT_MESSAGE_SQL, "extra_metadata", "jsonb"),
        ("chat timed metadata", chat._INSERT_TIMED_MESSAGE_SQL, "extra_metadata", "jsonb"),
        ("chat message time", chat._INSERT_TIMED_MESSAGE_SQL, "created_at", "timestamptz"),
        ("chat conversation created", chat._INSERT_CONVERSATION_SQL, "created_at", "timestamptz"),
        ("chat conversation updated", chat._INSERT_CONVERSATION_SQL, "updated_at", "timestamptz"),
        ("chat append touch time", chat._APPEND_TOUCH_SQL, "updated_at", "timestamptz"),
        ("chat conversation title", chat._UPDATE_CONVERSATION_SQL, "title", "text"),
        ("platform insert models", platform_provider_config._INSERT_IF_ABSENT_SQL, "model_ids", "jsonb"),
        ("platform update models", platform_provider_config._UPDATE_SQL, "model_ids", "jsonb"),
        ("task id lookup", task_jobs._SELECT_BY_ID_SQL, "id", "text"),
        ("task status result", task_jobs._UPDATE_STATUS_SQL, "result_json", "jsonb"),
        ("task status id", task_jobs._UPDATE_STATUS_SQL, "id", "text"),
        ("task reorder id", task_jobs._REORDER_SQL, "id", "text"),
        ("imported task result", task_jobs._CREATE_IMPORTED_TASK_SQL, "result_json", "jsonb"),
    ],
)
def test_data_api_named_parameter_casts_use_cast_function(name, sql, parameter, sql_type):
    """RDS Data API named parameters must use CAST(), not PostgreSQL :: syntax."""
    assert re.search(r":[A-Za-z_]\w*::", sql) is None, name
    assert f"CAST(:{parameter} AS {sql_type})" in sql, name


def test_chat_sql_casts_uuid_looking_ids_to_text():
    """The Data API binds UUID-looking strings as uuid; chat ids live in TEXT columns, so `text = uuid` would fail."""
    statements = {name: sql for name, sql in vars(chat).items() if name.endswith("_SQL") and isinstance(sql, str)}
    assert statements
    for name, sql in statements.items():
        bare = re.findall(r"(?<!CAST\()(?<![\w:]):(id|conversation_id|message_id|note_id)\b(?! AS text\))", sql)
        assert bare == [], f"{name} binds {bare} without CAST(... AS text)"
