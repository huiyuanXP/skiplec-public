"""Behavioral tests for the Data API task metadata repository."""

import json
from contextlib import contextmanager

import pytest

from app.persistence import task_jobs

ROW = {
    "id": "task-1",
    "clerk_user_id": "user_smoke",
    "type": "slides",
    "status": "completed",
    "folder_id": None,
    "note_sort_order": 0,
    "shared_source_task_id": None,
    "model": "gemini-2.5-flash",
    "original_filename": "slides.pdf",
    "short_id": "task-1",
    "display_name": None,
    "progress": 100,
    "current_step": None,
    "error_message": None,
    "result": '{"pages": 10}',
    "created_at": "2026-08-18T00:00:00+00:00",
    "updated_at": "2026-08-18T00:00:00+00:00",
}


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return list(self.database.rows)

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return 1


class _FakeDatabase:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)


def test_get_task_decodes_result_json(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.get_task("task-1")

    assert row is not None
    assert row["id"] == "task-1"
    assert row["result"] == {"pages": 10}


def test_list_active_uses_data_api(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    rows = task_jobs.list_active_tasks("user_smoke")

    assert len(rows) == 1
    assert "status IN" in database.calls[0][0]
    assert database.calls[0][1] == {"clerk_user_id": "user_smoke"}
    sql = database.calls[0][0]
    # The paused review has no 24h window; every other recoverable status does.
    assert "status = 'awaiting_outline_review'" in sql
    assert "'awaiting_outline_review'" not in sql.split("status IN (")[1].split(")")[0]
    assert "INTERVAL '24 hours'" in sql


def test_list_tasks_by_folder_scopes_and_orders_recordings(monkeypatch):
    from app.document_parsing.task_service import TaskType, task_manager

    result = {"screenshot_failure": {"reason": "unreadable", "readable_seconds": None, "expected_seconds": None}}
    database = _FakeDatabase([{**ROW, "type": "recording", "result": json.dumps(result)}])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)
    monkeypatch.setattr(task_manager, "_is_data_api_runtime", lambda: True)

    tasks = task_manager.get_tasks_by_folder("task-1", "user_smoke", TaskType.RECORDING)

    assert tasks[0].result == result
    sql, parameters = database.calls[0]
    assert "clerk_user_id = :clerk_user_id" in sql
    assert "short_id = :short_id" in sql
    assert "type = :task_type" in sql
    assert "ORDER BY created_at DESC" in sql
    assert parameters == {"clerk_user_id": "user_smoke", "short_id": "task-1", "task_type": "recording"}


def test_create_task_returns_row(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.create_task(
        task_id="task-1",
        clerk_user_id="user_smoke",
        task_type="slides",
        model="gemini-2.5-flash",
        original_filename="slides.pdf",
        short_id="task-1",
    )

    assert row["id"] == "task-1"
    parameters = database.calls[0][1]
    assert parameters["type"] == "slides"
    assert parameters["original_filename"] == "slides.pdf"


def test_update_task_status_merges_result(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.update_task_status(
        "task-1",
        "processing",
        progress=50,
        result={"pages": 11},
    )

    assert row is not None
    assert database.calls[0][1]["status"] == "processing"
    assert database.calls[0][1]["merge_result"] is True
    assert database.calls[0][1]["result_json"] == '{"pages":11}'


def test_update_task_status_skips_rows_in_blocked_statuses(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.update_task_status(
        "task-1",
        "processing",
        blocked_statuses=["cancelled", "failed"],
    )

    assert row is None
    assert "AND status NOT IN ('cancelled', 'failed')" in database.calls[0][0]


def test_update_task_status_rejects_non_enum_status_literals(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    with pytest.raises(ValueError):
        task_jobs.update_task_status("task-1", "processing", blocked_statuses=["x'; DROP TABLE task_jobs;--"])
    assert database.calls == []


def test_update_task_status_scopes_to_run_and_updates_model(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.update_task_status(
        "task-1",
        "processing",
        model="gpt-4o",
        run_id="run-1",
        blocked_statuses=["cancelled"],
    )

    assert row is not None
    sql, parameters = database.calls[0]
    assert "model = COALESCE(:model, model)" in sql
    assert "AND status NOT IN ('cancelled')" in sql
    assert (
        "AND COALESCE(result->'execution'->>'run_id', CAST(:run_id AS text)) = CAST(:run_id AS text)" in sql
    )
    assert parameters["model"] == "gpt-4o"
    assert parameters["run_id"] == "run-1"


def test_update_task_status_without_run_id_omits_the_run_guard(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    task_jobs.update_task_status("task-1", "processing")

    sql, parameters = database.calls[0]
    assert "COALESCE(result->'execution'" not in sql
    assert "run_id" not in parameters
    assert parameters["model"] is None


def test_update_task_status_casts_id_to_text(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    task_jobs.update_task_status("task-1", "processing")

    assert "WHERE id = CAST(:id AS text)" in database.calls[0][0]


def test_get_task_casts_id_to_text(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    task_jobs.get_task("task-1")

    assert "WHERE id = CAST(:id AS text)" in database.calls[0][0]


def test_cancel_superseded_note_tasks_updates_only_failed_or_waiting_note_generation_rows(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    assert task_jobs.cancel_superseded_note_tasks("task-1", "user_smoke") == 1

    sql, parameters = database.calls[0]
    assert "SET status = 'cancelled'" in sql
    assert "type = 'note_generation'" in sql
    assert "status IN ('failed', 'awaiting_outline_review')" in sql
    assert parameters == {"short_id": "task-1", "clerk_user_id": "user_smoke"}


def test_tasks_exist_for_folder_checks_rows(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    assert task_jobs.tasks_exist_for_folder("task-1", "user_smoke") is True


def test_find_by_shared_source_queries_owner_and_source(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.find_by_shared_source("user_smoke", "source-task-1")

    assert row is not None
    sql, parameters = database.calls[0]
    assert "shared_source_task_id = :shared_source_task_id" in sql
    assert parameters == {
        "clerk_user_id": "user_smoke",
        "shared_source_task_id": "source-task-1",
    }


def test_create_imported_task_persists_shared_metadata(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.create_imported_task(
        task_id="task-1",
        clerk_user_id="user_smoke",
        folder_id="folder-1",
        display_name="Imported note",
        shared_source_task_id="source-task-1",
    )

    assert row["id"] == "task-1"
    sql, parameters = database.calls[0]
    assert "INSERT INTO task_jobs" in sql
    assert "'shared_note'" in sql
    assert "'completed'" in sql
    assert "short_id" in sql
    assert parameters["folder_id"] == "folder-1"
    assert parameters["display_name"] == "Imported note"
    assert parameters["shared_source_task_id"] == "source-task-1"
    assert parameters["result_json"] == '{"imported_from_share":"source-task-1"}'


def test_create_exported_note_task_registers_a_completed_note_with_its_conversation(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    row = task_jobs.create_exported_note_task(
        task_id="task-1",
        clerk_user_id="user_smoke",
        display_name="Entropy notes",
        source_conversation_id="conv-1",
    )

    assert row["id"] == "task-1"
    sql, parameters = database.calls[0]
    assert "'note'" in sql and "'completed'" in sql
    assert parameters["display_name"] == "Entropy notes"
    assert parameters["result_json"] == '{"exported_from_conversation":"conv-1"}'

def test_delete_tasks_by_folder_limits_to_task_types(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    assert task_jobs.delete_tasks_by_folder(
        "task-1", "user_smoke", task_types=["paper_parse"]
    ) == 1

    sql, parameters = database.calls[0]
    assert sql.startswith("DELETE FROM task_jobs")
    assert "type IN (SELECT jsonb_array_elements_text(CAST(:task_types AS jsonb)))" in sql
    assert parameters == {
        "short_id": "task-1",
        "clerk_user_id": "user_smoke",
        "task_types": '["paper_parse"]',
    }


def test_delete_tasks_by_folder_without_types_keeps_default_sql_and_skips_empty_types(monkeypatch):
    database = _FakeDatabase([])
    monkeypatch.setattr(task_jobs, "_database", lambda: database)

    assert task_jobs.delete_tasks_by_folder("task-1", "user_smoke") == 1
    sql, parameters = database.calls[0]
    assert "type IN" not in sql
    assert parameters == {"short_id": "task-1", "clerk_user_id": "user_smoke"}

    assert task_jobs.delete_tasks_by_folder("task-1", "user_smoke", task_types=[]) == 0
    assert len(database.calls) == 1
