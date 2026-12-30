"""RDS Data API ownership and terminal transitions for serverless tasks."""

import re
from dataclasses import dataclass
from typing import Any, TypeGuard

from .data_api import DataApiDatabase

_TASK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
_NAMESPACE = re.compile(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*")
_ARTIFACT_PATH = re.compile(
    r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*"
)
_ERROR_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")

_CLAIM_SQL = """
UPDATE runtime_tasks
SET status = 'processing',
    error_code = NULL,
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE task_id = :task_id
  AND task_type = :job_type
  AND storage_namespace = :storage_namespace
  AND status = 'queued'
RETURNING task_id,
          storage_namespace,
          source_artifact_path,
          result_artifact_path,
          version
""".strip()
_SUCCEED_SQL = """
UPDATE runtime_tasks
SET status = 'succeeded',
    result_payload = :result,
    error_code = NULL,
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE task_id = :task_id
  AND status = 'processing'
  AND version = :version
""".strip()
_FAIL_SQL = """
UPDATE runtime_tasks
SET status = 'failed',
    error_code = :error_code,
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE task_id = :task_id
  AND status = 'processing'
  AND version = :version
""".strip()
_CANCEL_SQL = """
UPDATE runtime_tasks
SET status = 'cancelled',
    error_code = NULL,
    version = version + 1,
    updated_at = CURRENT_TIMESTAMP
WHERE task_id = :task_id
  AND status = 'processing'
  AND version = :version
""".strip()


class InvalidRuntimeTask(RuntimeError):
    """A claimed task contains artifact metadata outside its namespace."""


class RuntimeTaskStateConflict(RuntimeError):
    """A terminal transition lost ownership of the claimed task version."""


def _matches(
    value: object,
    pattern: re.Pattern[str],
    *,
    max_length: int = 512,
) -> TypeGuard[str]:
    return isinstance(value, str) and 0 < len(value) <= max_length and pattern.fullmatch(value) is not None


@dataclass(frozen=True)
class ClaimedRuntimeTask:
    task_id: str
    storage_namespace: str
    source_artifact_path: str
    result_artifact_path: str
    version: int

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> "ClaimedRuntimeTask":
        task_id = row.get("task_id")
        namespace = row.get("storage_namespace")
        source_path = row.get("source_artifact_path")
        result_path = row.get("result_artifact_path")
        version = row.get("version")
        if not _matches(task_id, _TASK_ID, max_length=128):
            raise InvalidRuntimeTask("claimed task id is invalid")
        if not _matches(namespace, _NAMESPACE):
            raise InvalidRuntimeTask("claimed storage namespace is invalid")
        if not _matches(source_path, _ARTIFACT_PATH) or not source_path.lower().endswith(".pdf"):
            raise InvalidRuntimeTask("claimed source artifact path is invalid")
        if not _matches(result_path, _ARTIFACT_PATH) or not result_path.lower().endswith(".json"):
            raise InvalidRuntimeTask("claimed result artifact path is invalid")
        if source_path == result_path or not isinstance(version, int) or isinstance(version, bool) or version < 1:
            raise InvalidRuntimeTask("claimed task metadata is invalid")
        return cls(task_id, namespace, source_path, result_path, version)

    @property
    def source_key(self) -> str:
        return f"{self.storage_namespace}/{self.source_artifact_path}"

    @property
    def result_key(self) -> str:
        return f"{self.storage_namespace}/{self.result_artifact_path}"


class RuntimeTaskStore:
    """Claim queued work once and guard terminal updates with its version."""

    def __init__(self, database: DataApiDatabase) -> None:
        self._database = database

    def claim(
        self,
        *,
        task_id: str,
        job_type: str,
        storage_namespace: str,
    ) -> ClaimedRuntimeTask | None:
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _CLAIM_SQL,
                {
                    "job_type": job_type,
                    "storage_namespace": storage_namespace,
                    "task_id": task_id,
                },
            )
        if not rows:
            return None
        if len(rows) != 1:
            raise InvalidRuntimeTask("task claim returned an invalid row count")
        return ClaimedRuntimeTask.from_row(rows[0])

    def _transition(
        self,
        sql: str,
        claimed: ClaimedRuntimeTask,
        parameters: dict[str, Any] | None = None,
    ) -> None:
        values = {
            **(parameters or {}),
            "task_id": claimed.task_id,
            "version": claimed.version,
        }
        with self._database.transaction() as transaction:
            affected = transaction.execute(sql, values)
        if affected != 1:
            raise RuntimeTaskStateConflict("lost task ownership before terminal transition")

    def mark_succeeded(self, claimed: ClaimedRuntimeTask, result: dict[str, Any]) -> None:
        self._transition(_SUCCEED_SQL, claimed, {"result": result})

    def mark_failed(self, claimed: ClaimedRuntimeTask, error_code: str) -> None:
        if _ERROR_CODE.fullmatch(error_code) is None:
            raise ValueError("worker error code must be a stable identifier")
        self._transition(_FAIL_SQL, claimed, {"error_code": error_code})

    def mark_cancelled(self, claimed: ClaimedRuntimeTask) -> None:
        self._transition(_CANCEL_SQL, claimed)
