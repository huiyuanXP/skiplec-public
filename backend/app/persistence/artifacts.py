"""RDS Data API artifact store: artifacts + artifact_heads over SQL.

Implements the same ``ArtifactStore`` interface as ``app.kernel.artifacts.SqlArtifactStore``.
Content IO is shared from ``BaseArtifactStore``; this module implements the batch index
write and read/delete queries. Writes run in one transaction per batch: a workspace-level
advisory lock serializes version allocation, one ``jsonb_to_recordset`` insert returns the
new rows, and accepted versions supersede older rows and move heads in the same transaction.
Reads use one non-transactional ``execute_statement`` call.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import replace
from datetime import UTC, datetime
from functools import cache
from typing import Any
from uuid import uuid4

import boto3  # type: ignore[import-untyped]

from app.kernel.artifacts import (
    _AGENT_NOTE_WRITES_SQL,
    AgentNoteWrite,
    Artifact,
    ArtifactHeadChanged,
    ArtifactStoreError,
    BaseArtifactStore,
    OpContext,
    OpRecord,
    PreparedArtifact,
    _check_expected_head,
    _check_reused_content,
    _decode_json,
    _mark_lineage_cleaned,
    _owned_workspace_filter,
    _parse_datetime,
    _validate_status,
    _workspace_lock_key,
    _WriteGuard,
    require_unrestricted_write,
    resolve_op_context,
)
from app.kernel.artifacts import _artifact_from_mapping as _record
from app.persistence.data_api import DataApiDatabase, DataApiTransaction

_COLUMNS = (
    "id, workspace, kind, key, version, content_ref, schema_version, status, "
    "validation_report, producer, input_lineage, params_hash, created_at, updated_at"
)
_ALIASED_COLUMNS = (
    "a.id AS id, a.workspace AS workspace, a.kind AS kind, a.key AS key, a.version AS version, "
    "a.content_ref AS content_ref, a.schema_version AS schema_version, a.status AS status, "
    "a.validation_report AS validation_report, a.producer AS producer, "
    "a.input_lineage AS input_lineage, a.params_hash AS params_hash, "
    "a.created_at AS created_at, a.updated_at AS updated_at"
)

_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended(CAST(:lock_key AS TEXT), 0))"

_MAX_VERSIONS_SQL = """
SELECT a.kind, a.key, MAX(a.version) AS version, MAX(h.version) AS head_version
FROM artifacts a
JOIN jsonb_to_recordset(CAST(:keys AS jsonb)) AS k(kind TEXT, key TEXT)
  ON a.kind = k.kind AND a.key = k.key
LEFT JOIN artifact_heads h
  ON h.workspace = CAST(:workspace AS TEXT)
 AND h.kind = a.kind
 AND h.key = a.key
WHERE a.workspace = CAST(:workspace AS TEXT)
GROUP BY a.kind, a.key
""".strip()

_INSERT_ARTIFACTS_BATCH_SQL = f"""
INSERT INTO artifacts (
    id, workspace, kind, key, version, content_ref, schema_version, status,
    validation_report, producer, input_lineage, params_hash, created_at, updated_at
)
SELECT
    r.id,
    CAST(:workspace AS TEXT),
    r.kind,
    r.key,
    r.version,
    r.content_ref,
    r.schema_version,
    r.status,
    r.validation_report,
    r.producer,
    r.input_lineage,
    r.params_hash,
    COALESCE(CAST(r.created_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP),
    COALESCE(CAST(r.created_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP)
FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS r(
    id TEXT,
    kind TEXT,
    key TEXT,
    version INTEGER,
    content_ref JSONB,
    schema_version INTEGER,
    status TEXT,
    validation_report JSONB,
    producer TEXT,
    input_lineage JSONB,
    params_hash TEXT,
    created_at TIMESTAMPTZ
)
RETURNING {_COLUMNS}
""".strip()

_SUPERSEDE_BATCH_SQL = """
UPDATE artifacts AS a
SET status = 'superseded',
    updated_at = CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:heads AS jsonb)) AS h(
    kind TEXT, key TEXT, version INTEGER
)
WHERE a.workspace = CAST(:workspace AS TEXT)
  AND a.kind = h.kind
  AND a.key = h.key
  AND a.version < h.version
  AND a.status = 'accepted'
""".strip()

_UPSERT_HEADS_BATCH_SQL = """
INSERT INTO artifact_heads (workspace, kind, key, artifact_id, version, updated_at)
SELECT
    CAST(:workspace AS TEXT),
    h.kind,
    h.key,
    h.artifact_id,
    h.version,
    CURRENT_TIMESTAMP
FROM jsonb_to_recordset(CAST(:heads AS jsonb)) AS h(
    kind TEXT, key TEXT, artifact_id TEXT, version INTEGER
)
ON CONFLICT (workspace, kind, key) DO UPDATE
SET artifact_id = EXCLUDED.artifact_id,
    version = EXCLUDED.version,
    updated_at = CURRENT_TIMESTAMP
""".strip()

_HEAD_JOIN_SQL = f"""
SELECT {_ALIASED_COLUMNS}
FROM artifacts a
JOIN artifact_heads h
  ON h.artifact_id = a.id
 AND h.workspace = a.workspace
WHERE h.workspace = CAST(:workspace AS TEXT)
  AND h.kind = CAST(:kind AS TEXT)
  AND h.key = CAST(:key AS TEXT)
""".strip()

_SELECT_ARTIFACT_SQL = f"""
SELECT {_COLUMNS}
FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND id = CAST(:id AS TEXT)
FOR UPDATE
""".strip()

_SETTLE_ARTIFACT_SQL = f"""
UPDATE artifacts
SET status = CAST(:status AS TEXT),
    validation_report = CAST(:validation_report AS jsonb),
    updated_at = CURRENT_TIMESTAMP
WHERE workspace = CAST(:workspace AS TEXT)
  AND id = CAST(:id AS TEXT)
RETURNING {_COLUMNS}
""".strip()

_RESTORE_ARTIFACT_SQL = f"""
UPDATE artifacts
SET status = 'accepted',
    updated_at = CURRENT_TIMESTAMP
WHERE workspace = CAST(:workspace AS TEXT)
  AND kind = CAST(:kind AS TEXT)
  AND key = CAST(:key AS TEXT)
  AND id = CAST(:id AS TEXT)
  AND status = 'superseded'
RETURNING {_COLUMNS}
""".strip()

_SELECT_VERSION_SQL = f"""
SELECT {_COLUMNS}
FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND kind = CAST(:kind AS TEXT)
  AND key = CAST(:key AS TEXT)
  AND version = :version
""".strip()

_HISTORY_SQL = f"""
SELECT {_COLUMNS}
FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND kind = CAST(:kind AS TEXT)
  AND key = CAST(:key AS TEXT)
ORDER BY version ASC
""".strip()

_AMEND_ARTIFACT_SQL = f"""
UPDATE artifacts
SET content_ref = CAST(:content_ref AS jsonb),
    validation_report = COALESCE(CAST(:validation_report AS jsonb), validation_report),
    updated_at = CURRENT_TIMESTAMP
WHERE workspace = CAST(:workspace AS TEXT)
  AND id = CAST(:id AS TEXT)
  AND EXISTS (
      SELECT 1 FROM artifact_heads h
      WHERE h.workspace = artifacts.workspace
        AND h.kind = artifacts.kind
        AND h.key = artifacts.key
        AND h.artifact_id = artifacts.id
  )
RETURNING {_COLUMNS}
""".strip()

_LATEST_ARTIFACT_WRITER_SQL = """
SELECT writer_type, writer_id
FROM op_records
WHERE workspace = CAST(:workspace AS TEXT)
  AND artifact_id = CAST(:artifact_id AS TEXT)
ORDER BY created_at DESC, id DESC
LIMIT 1
""".strip()

_LIST_HEADS_SQL = f"""
SELECT {_ALIASED_COLUMNS}
FROM artifacts a
JOIN artifact_heads h
  ON h.artifact_id = a.id
 AND h.workspace = a.workspace
WHERE h.workspace = CAST(:workspace AS TEXT)
""".strip()

_SUPERSEDE_HEAD_SQL = f"""
UPDATE artifacts
SET status = 'superseded',
    updated_at = CURRENT_TIMESTAMP
WHERE workspace = CAST(:workspace AS TEXT)
  AND id = (
      SELECT h.artifact_id
      FROM artifact_heads h
      WHERE h.workspace = CAST(:workspace AS TEXT)
        AND h.kind = CAST(:kind AS TEXT)
        AND h.key = CAST(:key AS TEXT)
  )
  AND status = 'accepted'
RETURNING {_COLUMNS}
""".strip()

_DELETE_HEAD_SQL = """
DELETE FROM artifact_heads
WHERE workspace = CAST(:workspace AS TEXT)
  AND kind = CAST(:kind AS TEXT)
  AND key = CAST(:key AS TEXT)
""".strip()

_DELETE_HEADS_WORKSPACES_SQL = """
DELETE FROM artifact_heads
WHERE workspace IN (SELECT value FROM jsonb_array_elements_text(CAST(:workspaces AS jsonb)))
""".strip()

_DELETE_ARTIFACTS_WORKSPACES_SQL = """
DELETE FROM artifacts
WHERE workspace IN (SELECT value FROM jsonb_array_elements_text(CAST(:workspaces AS jsonb)))
""".strip()


_OP_COLUMNS = (
    "id, workspace, artifact_id, artifact_kind, artifact_key, version_before, version_after, "
    "writer_type, writer_id, run_id, group_id, created_at"
)

_INSERT_OP_RECORDS_BATCH_SQL = """
INSERT INTO op_records (
    id, workspace, artifact_id, artifact_kind, artifact_key, version_before, version_after,
    writer_type, writer_id, run_id, group_id, created_at
)
SELECT
    r.id,
    CAST(:workspace AS TEXT),
    r.artifact_id,
    r.artifact_kind,
    r.artifact_key,
    r.version_before,
    r.version_after,
    r.writer_type,
    r.writer_id,
    r.run_id,
    r.group_id,
    COALESCE(CAST(r.created_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP)
FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS r(
    id TEXT,
    artifact_id TEXT,
    artifact_kind TEXT,
    artifact_key TEXT,
    version_before INTEGER,
    version_after INTEGER,
    writer_type TEXT,
    writer_id TEXT,
    run_id TEXT,
    group_id TEXT,
    created_at TIMESTAMPTZ
)
""".strip()

_GET_CHECKPOINT_SQL = f"""
SELECT {_OP_COLUMNS}
FROM op_records
WHERE id = CAST(:id AS TEXT)
""".strip()

_GROUP_CHECKPOINTS_SQL = f"""
SELECT {_OP_COLUMNS}
FROM op_records
WHERE workspace = CAST(:workspace AS TEXT)
  AND group_id = CAST(:group_id AS TEXT)
ORDER BY created_at ASC, id ASC
""".strip()

_GROUP_CHECKPOINTS_ANY_WORKSPACE_SQL = f"""
SELECT {_OP_COLUMNS}
FROM op_records
WHERE group_id = CAST(:group_id AS TEXT)
ORDER BY created_at ASC, id ASC
""".strip()

_WORKSPACE_CHECKPOINTS_SQL = f"""
SELECT {_OP_COLUMNS}
FROM op_records
WHERE workspace = CAST(:workspace AS TEXT)
ORDER BY created_at ASC, id ASC
""".strip()

_OWNED_WORKSPACES_SQL = """
SELECT DISTINCT workspace FROM artifacts
WHERE workspace = CAST(:root AS TEXT) OR workspace LIKE CAST(:prefix AS TEXT) ESCAPE '\\'
UNION
SELECT DISTINCT workspace FROM op_records
WHERE workspace = CAST(:root AS TEXT) OR workspace LIKE CAST(:prefix AS TEXT) ESCAPE '\\'
ORDER BY workspace ASC
""".strip()

_WORKSPACES_FILTER = "workspace IN (SELECT value FROM jsonb_array_elements_text(CAST(:workspaces AS jsonb)))"

_SELECT_ARTIFACTS_BY_WORKSPACES_SQL = f"""
SELECT {_COLUMNS}
FROM artifacts
WHERE {_WORKSPACES_FILTER}
ORDER BY created_at ASC, version ASC
""".strip()

_SELECT_HEADS_BY_WORKSPACES_SQL = f"""
SELECT artifact_id FROM artifact_heads
WHERE {_WORKSPACES_FILTER}
""".strip()

_SELECT_OP_RECORDS_BY_WORKSPACES_SQL = f"""
SELECT {_OP_COLUMNS}
FROM op_records
WHERE {_WORKSPACES_FILTER}
ORDER BY created_at ASC, id ASC
""".strip()

_DELETE_ARTIFACTS_SQL = """
DELETE FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND id IN (SELECT value FROM jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_DELETE_HEADS_BY_ARTIFACT_IDS_SQL = """
DELETE FROM artifact_heads
WHERE workspace = CAST(:workspace AS TEXT)
  AND artifact_id IN (SELECT value FROM jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_DELETE_OP_RECORDS_SQL = """
DELETE FROM op_records
WHERE id IN (SELECT value FROM jsonb_array_elements_text(CAST(:ids AS jsonb)))
""".strip()

_SELECT_WORKSPACE_LINEAGE_SQL = """
SELECT id, input_lineage
FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND input_lineage IS NOT NULL
""".strip()

_UPDATE_LINEAGE_SQL = """
UPDATE artifacts
SET input_lineage = CAST(:lineage AS jsonb)
WHERE id = CAST(:id AS TEXT)
""".strip()


def _required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ArtifactStoreError(f"{name} is required")
    return value


@cache
def _database() -> DataApiDatabase:
    return DataApiDatabase(
        boto3.client("rds-data"),
        resource_arn=_required_environment("DATABASE_CLUSTER_ARN"),
        secret_arn=_required_environment("DATABASE_SECRET_ARN"),
        database=_required_environment("DATABASE_NAME"),
    )


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _timestamp_parameter(value: Any) -> Any:
    if value is None:
        return None
    if hasattr(value, "tzinfo"):
        if value.tzinfo is not None:
            return value.astimezone(UTC).replace(tzinfo=None).isoformat()
        return value.isoformat()
    return value


def _op_record(row: dict[str, Any]) -> OpRecord:
    try:
        return OpRecord(
            id=str(row["id"]),
            workspace=str(row["workspace"]),
            artifact_id=str(row["artifact_id"]),
            artifact_kind=str(row["artifact_kind"]),
            artifact_key=str(row["artifact_key"]),
            version_before=(
                None if row.get("version_before") is None else int(row["version_before"])
            ),
            version_after=int(row["version_after"]),
            writer_type=str(row["writer_type"]),
            writer_id=str(row["writer_id"]),
            run_id=str(row["run_id"]) if row.get("run_id") is not None else None,
            group_id=str(row["group_id"]),
            created_at=_parse_datetime(row.get("created_at")),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise ArtifactStoreError("RDS Data API returned an invalid op record row") from exc


class DataApiArtifactStore(BaseArtifactStore):
    """Artifact index over the RDS Data API (PostgreSQL statements)."""

    def _read_rows(self, sql: str, parameters: dict[str, Any]) -> list[dict[str, Any]]:
        database = _database()
        query = getattr(database, "query", None)
        if callable(query):
            return list(query(sql, parameters))
        with database.transaction() as transaction:
            return list(transaction.query(sql, parameters))

    @contextmanager
    def _locked_transaction(self, workspace: str) -> Iterator[DataApiTransaction]:
        with _database().transaction() as transaction:
            transaction.query(_LOCK_SQL, {"lock_key": _workspace_lock_key(workspace)})
            yield transaction

    def _write_prepared_batch(
        self,
        workspace: str,
        prepared: Sequence[PreparedArtifact],
        *,
        op: OpContext | None = None,
        guard: _WriteGuard | None = None,
    ) -> list[Artifact]:
        items = list(prepared)
        if not items:
            return []
        for item in items:
            _validate_status(item.status)
        context = op or resolve_op_context(
            producer=None, writer_type=None, writer_id=None, run_id=None, group_id=None
        )
        ids = [str(uuid4()) for _ in items]
        rows: list[dict[str, Any]] = []
        op_rows: list[dict[str, Any]] = []
        keys: list[dict[str, str]] = []
        seen_keys: set[tuple[str, str]] = set()
        for item in items:
            pair = (item.kind, item.key)
            if pair not in seen_keys:
                seen_keys.add(pair)
                keys.append({"kind": item.kind, "key": item.key})
        try:
            with self._locked_transaction(workspace) as transaction:
                _check_reused_content(transaction, workspace, items)
                if guard is not None:
                    guard(transaction)
                existing_rows = transaction.query(
                    _MAX_VERSIONS_SQL,
                    {"workspace": workspace, "keys": _dump_json(keys)},
                )
                existing: dict[tuple[str, str], int] = {}
                head_versions: dict[tuple[str, str], int] = {}
                for row in existing_rows:
                    pair = (str(row["kind"]), str(row["key"]))
                    existing[pair] = int(row["version"])
                    head_version = row.get("head_version")
                    head_versions[pair] = int(head_version) if head_version is not None else existing[pair]
                for artifact_id, item in zip(ids, items, strict=True):
                    pair = (item.kind, item.key)
                    previous = existing.get(pair, 0)
                    version = previous + 1
                    existing[pair] = version
                    before = head_versions.get(pair, 0)
                    rows.append(
                        {
                            "id": artifact_id,
                            "kind": item.kind,
                            "key": item.key,
                            "version": version,
                            "content_ref": item.content_ref,
                            "schema_version": item.schema_version,
                            "status": item.status,
                            "validation_report": item.validation_report,
                            "producer": item.producer,
                            "input_lineage": item.input_lineage,
                            "params_hash": item.params_hash,
                            "created_at": _timestamp_parameter(item.created_at),
                        }
                    )
                    op_rows.append(
                        {
                            "id": str(uuid4()),
                            "artifact_id": artifact_id,
                            "artifact_kind": item.kind,
                            "artifact_key": item.key,
                            "version_before": before or None,
                            "version_after": version,
                            "writer_type": context.writer_type,
                            "writer_id": context.writer_id,
                            "run_id": context.run_id,
                            "group_id": context.group_id,
                            "created_at": _timestamp_parameter(item.created_at),
                        }
                    )
                    if item.status == "accepted":
                        head_versions[pair] = version
                inserted_rows = transaction.query(
                    _INSERT_ARTIFACTS_BATCH_SQL,
                    {"workspace": workspace, "rows": _dump_json(rows)},
                )
                transaction.execute(
                    _INSERT_OP_RECORDS_BATCH_SQL,
                    {"workspace": workspace, "rows": _dump_json(op_rows)},
                )
                accepted_heads: dict[tuple[str, str], dict[str, Any]] = {}
                for row in rows:
                    if row["status"] == "accepted":
                        accepted_heads[(row["kind"], row["key"])] = row
                final_statuses = {row["id"]: str(row["status"]) for row in rows}
                if accepted_heads:
                    for pair, head_row in accepted_heads.items():
                        for row in rows:
                            if (row["kind"], row["key"]) == pair and row["status"] == "accepted":
                                final_statuses[row["id"]] = (
                                    "accepted" if row["version"] == head_row["version"] else "superseded"
                                )
                    heads_payload = _dump_json(
                        [
                            {
                                "kind": head["kind"],
                                "key": head["key"],
                                "artifact_id": head["id"],
                                "version": head["version"],
                            }
                            for head in accepted_heads.values()
                        ]
                    )
                    transaction.execute(
                        _SUPERSEDE_BATCH_SQL,
                        {"workspace": workspace, "heads": heads_payload},
                    )
                    transaction.execute(
                        _UPSERT_HEADS_BATCH_SQL,
                        {"workspace": workspace, "heads": heads_payload},
                    )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not write artifacts for {workspace}") from exc
        if len(inserted_rows) != len(ids):
            raise ArtifactStoreError("Artifact batch write returned an unexpected row count")
        by_id = {str(row["id"]): _record(row) for row in inserted_rows}
        artifacts: list[Artifact] = []
        for artifact_id in ids:
            artifact = by_id.get(artifact_id)
            if artifact is None:
                raise ArtifactStoreError("Artifact batch write lost a row")
            final_status = final_statuses.get(artifact_id, artifact.status)
            artifacts.append(artifact if artifact.status == final_status else replace(artifact, status=final_status))
        return artifacts

    def head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        try:
            rows = self._read_rows(_HEAD_JOIN_SQL, {"workspace": workspace, "kind": kind, "key": key})
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Artifact head lookup failed for {kind}/{key}") from exc
        return _record(rows[0]) if rows else None

    def get(self, workspace: str, kind: str, key: str, version: int | None = None) -> Artifact | None:
        if version is None:
            return self.head(workspace, kind, key)
        try:
            rows = self._read_rows(
                _SELECT_VERSION_SQL,
                {"workspace": workspace, "kind": kind, "key": key, "version": version},
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Artifact lookup failed for {kind}/{key}") from exc
        return _record(rows[0]) if rows else None

    def history(self, workspace: str, kind: str, key: str) -> list[Artifact]:
        try:
            rows = self._read_rows(_HISTORY_SQL, {"workspace": workspace, "kind": kind, "key": key})
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Artifact history failed for {kind}/{key}") from exc
        return [_record(row) for row in rows]

    def history_page(
        self,
        workspace: str,
        kind: str,
        key: str,
        *,
        limit: int,
        offset: int,
        exclude_id: str | None = None,
    ) -> list[Artifact]:
        sql = f"""
SELECT {_COLUMNS}
FROM artifacts
WHERE workspace = CAST(:workspace AS TEXT)
  AND kind = CAST(:kind AS TEXT)
  AND key = CAST(:key AS TEXT)
"""
        parameters: dict[str, Any] = {"workspace": workspace, "kind": kind, "key": key}
        if exclude_id is not None:
            sql += "  AND id != CAST(:exclude_id AS TEXT)\n"
            parameters["exclude_id"] = exclude_id
        sql += "ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset"
        parameters["limit"] = limit
        parameters["offset"] = offset
        try:
            rows = self._read_rows(sql, parameters)
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Artifact history page failed for {kind}/{key}") from exc
        return [_record(row) for row in rows]

    def _update_artifact_content(
        self,
        workspace: str,
        artifact_id: str,
        *,
        expected_kind: str,
        expected_key: str,
        content_ref: dict[str, Any],
        validation_report: dict[str, Any] | None,
        expected_writer_id: str | None = None,
    ) -> Artifact:
        try:
            with self._locked_transaction(workspace) as transaction:
                if expected_writer_id is not None:
                    op_rows = transaction.query(
                        _LATEST_ARTIFACT_WRITER_SQL,
                        {"workspace": workspace, "artifact_id": artifact_id},
                    )
                    if not op_rows or str(op_rows[0]["writer_id"]) != expected_writer_id:
                        raise ArtifactStoreError(f"Artifact {artifact_id} is not owned by the current writer")
                rows = transaction.query(
                    _AMEND_ARTIFACT_SQL,
                    {
                        "workspace": workspace,
                        "id": artifact_id,
                        "content_ref": _dump_json(content_ref),
                        "validation_report": _dump_json(validation_report) if validation_report is not None else None,
                    },
                )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not update artifact {artifact_id} in {workspace}") from exc
        if not rows:
            raise ArtifactStoreError(f"Artifact {artifact_id} is no longer the current head")
        return _record(rows[0])

    def latest_artifact_writer(self, workspace: str, artifact_id: str) -> tuple[str, str] | None:
        try:
            rows = self._read_rows(
                _LATEST_ARTIFACT_WRITER_SQL,
                {"workspace": workspace, "artifact_id": artifact_id},
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Artifact writer lookup failed for {artifact_id}") from exc
        if not rows:
            return None
        return str(rows[0]["writer_type"]), str(rows[0]["writer_id"])

    def list_heads(
        self, workspace: str, *, kind: str | None = None, key: str | None = None
    ) -> list[Artifact]:
        sql = _LIST_HEADS_SQL
        parameters: dict[str, Any] = {"workspace": workspace}
        if kind is not None:
            sql += "\n  AND a.kind = CAST(:kind AS TEXT)"
            parameters["kind"] = kind
        if key is not None:
            sql += "\n  AND a.key = CAST(:key AS TEXT)"
            parameters["key"] = key
        sql += "\nORDER BY a.kind, a.key"
        try:
            rows = self._read_rows(sql, parameters)
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Artifact head listing failed") from exc
        return [_record(row) for row in rows]

    @contextmanager
    def _locked_artifact(
        self, workspace: str, artifact_id: str
    ) -> Iterator[tuple[DataApiTransaction, Artifact]]:
        try:
            with self._locked_transaction(workspace) as transaction:
                rows = transaction.query(_SELECT_ARTIFACT_SQL, {"workspace": workspace, "id": artifact_id})
                if not rows:
                    raise ArtifactStoreError(f"Artifact {artifact_id} not found in {workspace}")
                yield transaction, _record(rows[0])
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not update artifact {artifact_id} in {workspace}") from exc

    @staticmethod
    def _settle_artifact(
        transaction: DataApiTransaction, artifact: Artifact, status: str, validation_report: dict[str, Any] | None
    ) -> Artifact:
        rows = transaction.query(
            _SETTLE_ARTIFACT_SQL,
            {
                "workspace": artifact.workspace,
                "id": artifact.id,
                "status": status,
                "validation_report": _dump_json(validation_report) if validation_report is not None else None,
            },
        )
        return _record(rows[0])

    @staticmethod
    def _set_head(transaction: DataApiTransaction, artifact: Artifact) -> None:
        head = {"kind": artifact.kind, "key": artifact.key, "artifact_id": artifact.id, "version": artifact.version}
        transaction.execute(_UPSERT_HEADS_BATCH_SQL, {"workspace": artifact.workspace, "heads": _dump_json([head])})

    def settle_staged(
        self,
        workspace: str,
        artifact_id: str,
        *,
        accept: bool,
        validation_report: dict[str, Any] | None,
        expected_head_id: str | None = None,
        expected_head_sha256: str | None = None,
    ) -> Artifact:
        with self._locked_artifact(workspace, artifact_id) as (transaction, artifact):
            if artifact.status != "staged":
                raise ArtifactStoreError(f"Expected staged artifact {artifact_id}")
            if not accept:
                return self._settle_artifact(transaction, artifact, "rejected", validation_report)
            parameters = {"workspace": workspace, "kind": artifact.kind, "key": artifact.key}
            rows = transaction.query(_HEAD_JOIN_SQL, parameters)
            head = _record(rows[0]) if rows else None
            _check_expected_head(head, expected_head_id, expected_head_sha256)
            if head is not None:
                transaction.query(_SUPERSEDE_HEAD_SQL, parameters)
            accepted = self._settle_artifact(transaction, artifact, "accepted", validation_report)
            self._set_head(transaction, accepted)
            return accepted

    def revert_settled(
        self,
        workspace: str,
        artifact_id: str,
        *,
        previous_id: str | None,
        validation_report: dict[str, Any] | None = None,
    ) -> Artifact | None:
        with self._locked_artifact(workspace, artifact_id) as (transaction, artifact):
            parameters = {"workspace": workspace, "kind": artifact.kind, "key": artifact.key}
            rows = transaction.query(_HEAD_JOIN_SQL, parameters)
            head = _record(rows[0]) if rows else None
            if head is None or head.id != artifact_id:
                raise ArtifactHeadChanged(head)
            self._settle_artifact(transaction, artifact, "rejected", validation_report)
            if previous_id is None:
                transaction.execute(_DELETE_HEAD_SQL, parameters)
                return None
            rows = transaction.query(_RESTORE_ARTIFACT_SQL, {**parameters, "id": previous_id})
            if not rows:
                raise ArtifactStoreError(f"Invalid previous head {previous_id}")
            previous = _record(rows[0])
            self._set_head(transaction, previous)
            return previous

    def supersede_head(self, workspace: str, kind: str, key: str) -> Artifact | None:
        require_unrestricted_write()
        parameters = {"workspace": workspace, "kind": kind, "key": key}
        try:
            with self._locked_transaction(workspace) as transaction:
                rows = transaction.query(_SUPERSEDE_HEAD_SQL, parameters)
                transaction.execute(_DELETE_HEAD_SQL, parameters)
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError(f"Could not supersede artifact head for {kind}/{key}") from exc
        return _record(rows[0]) if rows else None

    def delete_workspaces(self, workspaces: Sequence[str]) -> int:
        require_unrestricted_write()
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return 0
        try:
            with _database().transaction() as transaction:
                transaction.execute(
                    "DELETE FROM workspace_migrations WHERE " + _WORKSPACES_FILTER,
                    {"workspaces": _dump_json(targets)},
                )
                transaction.execute(
                    "DELETE FROM op_records WHERE "
                    + _WORKSPACES_FILTER,
                    {"workspaces": _dump_json(targets)},
                )
                transaction.execute(_DELETE_HEADS_WORKSPACES_SQL, {"workspaces": _dump_json(targets)})
                deleted = transaction.execute(
                    _DELETE_ARTIFACTS_WORKSPACES_SQL, {"workspaces": _dump_json(targets)}
                )
                return int(deleted)
        except Exception as exc:
            raise ArtifactStoreError("Artifact workspace deletion failed") from exc

    def get_checkpoint(self, checkpoint_id: str) -> OpRecord | None:
        try:
            rows = self._read_rows(_GET_CHECKPOINT_SQL, {"id": checkpoint_id})
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Checkpoint lookup failed") from exc
        return _op_record(rows[0]) if rows else None

    def list_group_checkpoints(self, workspace: str, group_id: str) -> list[OpRecord]:
        try:
            rows = self._read_rows(
                _GROUP_CHECKPOINTS_SQL, {"workspace": workspace, "group_id": group_id}
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Checkpoint group listing failed") from exc
        return [_op_record(row) for row in rows]

    def list_checkpoints_by_group(self, group_id: str) -> list[OpRecord]:
        try:
            rows = self._read_rows(_GROUP_CHECKPOINTS_ANY_WORKSPACE_SQL, {"group_id": group_id})
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Checkpoint group listing failed") from exc
        return [_op_record(row) for row in rows]

    def list_agent_note_writes(self, owner_username: str, after: datetime) -> list[AgentNoteWrite]:
        _, escaped = _owned_workspace_filter(owner_username)
        try:
            rows = self._read_rows(
                _AGENT_NOTE_WRITES_SQL.format(cutoff="CAST(:cutoff AS TIMESTAMPTZ)"),
                {"prefix": escaped + "/tasks/%", "cutoff": _timestamp_parameter(after)},
            )
            return [AgentNoteWrite(**{**row, "created_at": _parse_datetime(row["created_at"])}) for row in rows]
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Agent note write listing failed") from exc

    def list_workspace_checkpoints(self, workspace: str) -> list[OpRecord]:
        try:
            rows = self._read_rows(_WORKSPACE_CHECKPOINTS_SQL, {"workspace": workspace})
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Checkpoint listing failed") from exc
        return [_op_record(row) for row in rows]

    def list_workspaces_for_owner(self, owner_username: str) -> list[str]:
        root, escaped = _owned_workspace_filter(owner_username)
        try:
            rows = self._read_rows(
                _OWNED_WORKSPACES_SQL, {"root": root, "prefix": escaped + "/%"}
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Artifact workspace listing failed") from exc
        return [str(row["workspace"]) for row in rows]

    def list_artifacts(self, workspaces: Sequence[str]) -> list[Artifact]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return []
        try:
            rows = self._read_rows(
                _SELECT_ARTIFACTS_BY_WORKSPACES_SQL, {"workspaces": _dump_json(targets)}
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Artifact listing failed") from exc
        return [_record(row) for row in rows]

    def list_head_artifact_ids(self, workspaces: Sequence[str]) -> set[str]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return set()
        try:
            rows = self._read_rows(
                _SELECT_HEADS_BY_WORKSPACES_SQL, {"workspaces": _dump_json(targets)}
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Artifact head listing failed") from exc
        return {str(row["artifact_id"]) for row in rows}

    def list_op_records(self, workspaces: Sequence[str]) -> list[OpRecord]:
        targets = list(dict.fromkeys(workspaces))
        if not targets:
            return []
        try:
            rows = self._read_rows(
                _SELECT_OP_RECORDS_BY_WORKSPACES_SQL, {"workspaces": _dump_json(targets)}
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Op record listing failed") from exc
        return [_op_record(row) for row in rows]

    def delete_artifacts(self, workspace: str, artifact_ids: Sequence[str]) -> int:
        require_unrestricted_write()
        targets = list(dict.fromkeys(artifact_ids))
        if not targets:
            return 0
        parameters = {"workspace": workspace, "ids": _dump_json(targets)}
        try:
            with _database().transaction() as transaction:
                transaction.execute(_DELETE_HEADS_BY_ARTIFACT_IDS_SQL, parameters)
                return int(transaction.execute(_DELETE_ARTIFACTS_SQL, parameters))
        except Exception as exc:
            raise ArtifactStoreError("Artifact deletion failed") from exc

    def delete_op_records(self, record_ids: Sequence[str]) -> int:
        targets = list(dict.fromkeys(record_ids))
        if not targets:
            return 0
        try:
            with _database().transaction() as transaction:
                return int(
                    transaction.execute(_DELETE_OP_RECORDS_SQL, {"ids": _dump_json(targets)})
                )
        except Exception as exc:
            raise ArtifactStoreError("Op record deletion failed") from exc

    def clean_lineage_references(self, workspace: str, cleaned_ids: set[str]) -> int:
        if not cleaned_ids:
            return 0
        try:
            rows = self._read_rows(_SELECT_WORKSPACE_LINEAGE_SQL, {"workspace": workspace})
            updates: list[tuple[str, Any]] = []
            for row in rows:
                updated = _mark_lineage_cleaned(_decode_json(row.get("input_lineage")), cleaned_ids)
                if updated is not None:
                    updates.append((str(row["id"]), updated))
            if not updates:
                return 0
            with _database().transaction() as transaction:
                for artifact_id, lineage in updates:
                    transaction.execute(
                        _UPDATE_LINEAGE_SQL,
                        {"id": artifact_id, "lineage": _dump_json(lineage)},
                    )
            return len(updates)
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Lineage cleanup update failed") from exc

    def is_workspace_migrated(self, workspace: str, name: str) -> bool:
        try:
            rows = self._read_rows(
                "SELECT 1 AS found FROM workspace_migrations "
                "WHERE workspace = CAST(:workspace AS TEXT) AND name = CAST(:name AS TEXT)",
                {"workspace": workspace, "name": name},
            )
        except ArtifactStoreError:
            raise
        except Exception as exc:
            raise ArtifactStoreError("Workspace migration lookup failed") from exc
        return bool(rows)

    def mark_workspace_migrated(self, workspace: str, name: str, *, migrated_at: datetime | None = None) -> None:
        try:
            with _database().transaction() as transaction:
                transaction.execute(
                    "INSERT INTO workspace_migrations (workspace, name, migrated_at) "
                    "VALUES (CAST(:workspace AS TEXT), CAST(:name AS TEXT), "
                    "COALESCE(CAST(:migrated_at AS TIMESTAMPTZ), CURRENT_TIMESTAMP)) "
                    "ON CONFLICT (workspace, name) DO NOTHING",
                    {
                        "workspace": workspace,
                        "name": name,
                        "migrated_at": _timestamp_parameter(migrated_at),
                    },
                )
        except Exception as exc:
            raise ArtifactStoreError("Workspace migration marker write failed") from exc
