"""Behavioral tests for atomic runtime-task ownership and transitions."""

import importlib.util
from contextlib import nullcontext
from unittest.mock import MagicMock

import pytest


def test_claim_atomically_owns_one_queued_pdf_probe() -> None:
    assert importlib.util.find_spec("app.persistence.task_store") is not None, (
        "the serverless runtime task store must exist"
    )
    from app.persistence.task_store import RuntimeTaskStore

    transaction = MagicMock()
    transaction.query.return_value = [
        {
            "task_id": "probe-1",
            "storage_namespace": "users/owner_1/tasks/probe_1",
            "source_artifact_path": "inputs/lecture.pdf",
            "result_artifact_path": "results/pdf-probe.json",
            "version": 4,
        }
    ]
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)

    claimed = RuntimeTaskStore(database).claim(
        task_id="probe-1",
        job_type="pdf_probe",
        storage_namespace="users/owner_1/tasks/probe_1",
    )

    assert claimed is not None
    assert claimed.source_key == "users/owner_1/tasks/probe_1/inputs/lecture.pdf"
    assert claimed.result_key == "users/owner_1/tasks/probe_1/results/pdf-probe.json"
    assert claimed.version == 4
    transaction.query.assert_called_once()
    sql, parameters = transaction.query.call_args.args
    assert "UPDATE runtime_tasks" in sql
    assert "status = 'queued'" in sql
    assert "status = 'processing'" in sql
    assert "RETURNING" in sql
    assert "SELECT" not in sql.upper()
    assert parameters == {
        "job_type": "pdf_probe",
        "storage_namespace": "users/owner_1/tasks/probe_1",
        "task_id": "probe-1",
    }


def test_duplicate_or_mismatched_claim_is_an_idempotent_rejection() -> None:
    from app.persistence.task_store import RuntimeTaskStore

    transaction = MagicMock()
    transaction.query.return_value = []
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)

    claimed = RuntimeTaskStore(database).claim(
        task_id="probe-1",
        job_type="pdf_probe",
        storage_namespace="users/owner_1/tasks/probe_1",
    )

    assert claimed is None


@pytest.mark.parametrize(
    ("unsafe_path", "expected_message"),
    [
        ("../production.pdf", "source artifact path"),
        ("inputs/../../production.pdf", "source artifact path"),
        ("/production.pdf", "source artifact path"),
        ("inputs/lecture.txt", "source artifact path"),
    ],
)
def test_claim_rejects_unsafe_or_non_pdf_record_paths(unsafe_path, expected_message) -> None:
    from app.persistence.task_store import InvalidRuntimeTask, RuntimeTaskStore

    transaction = MagicMock()
    transaction.query.return_value = [
        {
            "task_id": "probe-1",
            "storage_namespace": "users/owner_1/tasks/probe_1",
            "source_artifact_path": unsafe_path,
            "result_artifact_path": "results/pdf-probe.json",
            "version": 1,
        }
    ]
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)

    with pytest.raises(InvalidRuntimeTask, match=expected_message):
        RuntimeTaskStore(database).claim(
            task_id="probe-1",
            job_type="pdf_probe",
            storage_namespace="users/owner_1/tasks/probe_1",
        )


def test_success_transition_is_version_guarded_and_persists_json_result() -> None:
    from app.persistence.task_store import ClaimedRuntimeTask, RuntimeTaskStore

    transaction = MagicMock()
    transaction.execute.return_value = 1
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)
    claimed = ClaimedRuntimeTask(
        task_id="probe-1",
        storage_namespace="users/owner_1/tasks/probe_1",
        source_artifact_path="inputs/lecture.pdf",
        result_artifact_path="results/pdf-probe.json",
        version=4,
    )
    result = {"job_type": "pdf_probe", "page_count": 2, "sha256": "a" * 64}

    RuntimeTaskStore(database).mark_succeeded(claimed, result)

    sql, parameters = transaction.execute.call_args.args
    assert "status = 'succeeded'" in sql
    assert "status = 'processing'" in sql
    assert "version = :version" in sql
    assert "version = version + 1" in sql
    assert parameters == {"result": result, "task_id": "probe-1", "version": 4}


@pytest.mark.parametrize(
    ("method_name", "expected_status", "error_code"),
    [
        ("mark_failed", "failed", "invalid_pdf"),
        ("mark_cancelled", "cancelled", None),
    ],
)
def test_non_success_terminal_transitions_are_sanitized_and_version_guarded(
    method_name,
    expected_status,
    error_code,
) -> None:
    from app.persistence.task_store import ClaimedRuntimeTask, RuntimeTaskStore

    transaction = MagicMock()
    transaction.execute.return_value = 1
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)
    claimed = ClaimedRuntimeTask(
        task_id="probe-1",
        storage_namespace="users/owner_1/tasks/probe_1",
        source_artifact_path="inputs/lecture.pdf",
        result_artifact_path="results/pdf-probe.json",
        version=4,
    )
    store = RuntimeTaskStore(database)

    if error_code is None:
        getattr(store, method_name)(claimed)
    else:
        getattr(store, method_name)(claimed, error_code)

    sql, parameters = transaction.execute.call_args.args
    assert f"status = '{expected_status}'" in sql
    assert "status = 'processing'" in sql
    assert "version = :version" in sql
    assert parameters["task_id"] == "probe-1"
    assert parameters["version"] == 4
    assert "error_detail" not in parameters
    assert parameters.get("error_code") == error_code


def test_lost_terminal_transition_raises_a_state_conflict() -> None:
    from app.persistence.task_store import (
        ClaimedRuntimeTask,
        RuntimeTaskStateConflict,
        RuntimeTaskStore,
    )

    transaction = MagicMock()
    transaction.execute.return_value = 0
    database = MagicMock()
    database.transaction.return_value = nullcontext(transaction)
    claimed = ClaimedRuntimeTask(
        task_id="probe-1",
        storage_namespace="users/owner_1/tasks/probe_1",
        source_artifact_path="inputs/lecture.pdf",
        result_artifact_path="results/pdf-probe.json",
        version=4,
    )

    with pytest.raises(RuntimeTaskStateConflict, match="lost task ownership"):
        RuntimeTaskStore(database).mark_cancelled(claimed)
