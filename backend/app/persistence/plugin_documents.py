"""Plugin document indexes and links in the caller's artifact or trash transaction."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Any, TypedDict

from app.kernel.retention import RETENTION_DAYS
from app.persistence.data_api import DataApiTransaction
from app.persistence.sql_transaction import SqlTransaction

Transaction = SqlTransaction | DataApiTransaction
Link = tuple[str, str]

_CLAIM_CUTOFF = f"CURRENT_TIMESTAMP - INTERVAL '{RETENTION_DAYS + 1} days'"

# Notes can live entirely in object storage. Only their trash markers are authoritative here.
_LIVE_LINK = """
(
    (l.target_type = 'note' AND NOT EXISTS (
        SELECT 1 FROM note_trash n
        WHERE n.clerk_user_id = d.clerk_user_id AND CAST(n.task_id AS text) = CAST(l.target_id AS text)
    ))
    OR (l.target_type = 'point' AND EXISTS (
        SELECT 1 FROM knowledge_points p
        WHERE p.clerk_user_id = d.clerk_user_id AND CAST(p.id AS text) = CAST(l.target_id AS text)
          AND p.deleted_at IS NULL
    ))
    OR (l.target_type = 'course' AND EXISTS (
        SELECT 1 FROM courses c
        WHERE c.clerk_user_id = d.clerk_user_id AND CAST(c.id AS text) = CAST(l.target_id AS text)
          AND c.deleted_at IS NULL
    ))
)
"""

# bool_or returns NULL for a standalone document, which stays accessible on its own.
_LINKS_LIVE = f"""COALESCE((
    SELECT bool_or({_LIVE_LINK}) FROM plugin_document_links l
    WHERE l.document_id = d.id
), TRUE)"""
_VISIBLE = f"(d.deleted_at IS NULL AND {_LINKS_LIVE})"

_LINKS = """COALESCE((
    SELECT CAST(json_agg(json_build_object('type', l.target_type, 'id', l.target_id)
                         ORDER BY l.target_type, l.target_id) AS text)
    FROM plugin_document_links l WHERE l.document_id = d.id
), '[]') AS links"""

_INPUT_LINKS = """
SELECT CAST(value AS jsonb) ->> 0 AS target_type, CAST(value AS jsonb) ->> 1 AS target_id
FROM jsonb_array_elements_text(CAST(:links AS jsonb))
"""

_HAS_TARGET = """EXISTS (
    SELECT 1 FROM plugin_document_links l
    WHERE l.document_id = d.id AND l.target_type = :target_type AND l.target_id = CAST(:target_id AS text)
)"""


def _documents(tx: Transaction, sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
    rows = tx.query(sql, params)
    for row in rows:
        row["links"] = json.loads(row["links"])
    return rows


_FIND = f"""
SELECT d.*, {_VISIBLE} AS visible, {_LINKS_LIVE} AS links_live, {_LINKS}
FROM plugin_documents d WHERE d.clerk_user_id = CAST(:user AS text)
"""


def find(tx: Transaction, user: str, document_id: str) -> dict[str, Any] | None:
    rows = _documents(tx, _FIND + " AND d.id = CAST(:id AS text)", {"user": user, "id": document_id})
    return rows[0] if rows else None


def find_by_key(
    tx: Transaction, user: str, kind: str, key: str, *, lock: bool = False
) -> dict[str, Any] | None:
    sql = _FIND + " AND d.kind = :kind AND d.key = CAST(:key AS text)"
    if lock:
        sql += " FOR UPDATE OF d"
    rows = _documents(tx, sql, {"user": user, "kind": kind, "key": key})
    return rows[0] if rows else None


def list_documents(
    tx: Transaction,
    user: str,
    workspace: str,
    *,
    plugin_id: str | None = None,
    collection: str | None = None,
    key: str | None = None,
    link: Link | None = None,
    query: str | None = None,
    limit: int,
    offset: int,
) -> tuple[list[dict[str, Any]], int]:
    params: dict[str, Any] = {"user": user, "workspace": workspace, "limit": limit, "offset": offset}
    filters = ["d.clerk_user_id = CAST(:user AS text)", _VISIBLE]
    if plugin_id is not None:
        filters.append("split_part(d.kind, '.', 2) = CAST(:plugin_id AS text)")
        params["plugin_id"] = plugin_id
    if collection is not None:
        filters.append("split_part(d.kind, '.', 3) = CAST(:collection AS text)")
        params["collection"] = collection
    if key is not None:
        filters.append("d.key = CAST(:key AS text)")
        params["key"] = key
    if query is not None:
        filters.append("strpos(lower(d.name), lower(CAST(:query AS text))) > 0")
        params["query"] = query
    if link is not None:
        filters.append(_HAS_TARGET)
        params["target_type"], params["target_id"] = link

    # Keep the count and page in one snapshot, including offsets beyond the last row.
    rows = _documents(
        tx,
        f"""
        WITH matched AS (
            SELECT d.*, h.version, CAST(a.content_ref ->> 'size' AS bigint) AS size
            FROM plugin_documents d
            JOIN artifact_heads h ON h.workspace = :workspace AND h.kind = d.kind AND h.key = d.key
            JOIN artifacts a ON CAST(a.id AS text) = CAST(h.artifact_id AS text)
            WHERE {" AND ".join(filters)}
        )
        SELECT d.*, counts.total, {_LINKS}
        FROM (SELECT count(*) AS total FROM matched) counts
        LEFT JOIN (SELECT * FROM matched ORDER BY updated_at DESC, id LIMIT :limit OFFSET :offset) d ON TRUE
        ORDER BY d.updated_at DESC, d.id
        """,
        params,
    )
    total = int(rows[0]["total"])
    for row in rows:
        del row["total"]
    return ([row for row in rows if row["id"] is not None], total)


def save(
    tx: Transaction,
    user: str,
    *,
    document_id: str,
    kind: str,
    key: str,
    name: str,
    links: Sequence[Link],
) -> None:
    saved = tx.execute(
        """
        INSERT INTO plugin_documents AS d (id, clerk_user_id, kind, key, name)
        VALUES (:id, CAST(:user AS text), :kind, CAST(:key AS text), :name)
        ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = CURRENT_TIMESTAMP
        WHERE d.clerk_user_id = EXCLUDED.clerk_user_id AND d.kind = EXCLUDED.kind AND d.key = EXCLUDED.key
        """,
        {"id": document_id, "user": user, "kind": kind, "key": key, "name": name},
    )
    if not saved:
        raise ValueError("Plugin document id belongs to another document")

    # Keep matching rows intact so undo can identify links added by a merge.
    tx.execute(
        f"""
        WITH wanted AS ({_INPUT_LINKS}), removed AS (
            DELETE FROM plugin_document_links l
            WHERE l.document_id = CAST(:id AS text) AND NOT EXISTS (
                SELECT 1 FROM wanted w WHERE w.target_type = l.target_type AND w.target_id = l.target_id
            )
        )
        INSERT INTO plugin_document_links (document_id, target_type, target_id)
        SELECT :id, target_type, target_id FROM wanted
        ON CONFLICT DO NOTHING
        """,
        {"id": document_id, "links": json.dumps(links)},
    )


def save_titles(tx: Transaction, plugin_id: str, titles: Mapping[str, str]) -> None:
    tx.execute(
        """
        INSERT INTO plugin_titles AS t (plugin_id, titles) VALUES (CAST(:plugin_id AS text), CAST(:titles AS jsonb))
        ON CONFLICT (plugin_id) DO UPDATE
        SET titles = EXCLUDED.titles, updated_at = CURRENT_TIMESTAMP
        WHERE t.titles IS DISTINCT FROM EXCLUDED.titles
        """,
        {"plugin_id": plugin_id, "titles": json.dumps(titles, ensure_ascii=False)},
    )


class _Summary(TypedDict):
    count: int
    updated_at: datetime
    titles: dict[str, str]


def summaries(tx: Transaction, user: str) -> dict[str, _Summary]:
    rows = tx.query(
        f"""
        SELECT split_part(d.kind, '.', 2) AS plugin_id,
               count(*) AS document_count,
               max(d.updated_at) AS updated_at,
               max(CAST(t.titles AS text)) AS titles
        FROM plugin_documents d
        LEFT JOIN plugin_titles t ON t.plugin_id = split_part(d.kind, '.', 2)
        WHERE d.clerk_user_id = CAST(:user AS text) AND {_VISIBLE}
        GROUP BY split_part(d.kind, '.', 2)
        """,
        {"user": user},
    )
    return {
        row["plugin_id"]: {
            "count": int(row["document_count"]),
            "updated_at": row["updated_at"],
            "titles": json.loads(row["titles"]) if row["titles"] is not None else {},
        }
        for row in rows
    }


def dead_links(tx: Transaction, user: str, links: Sequence[Link]) -> list[Link]:
    if not links:
        return []
    rows = tx.query(
        f"""
        SELECT l.target_type, l.target_id FROM ({_INPUT_LINKS}) l
        CROSS JOIN (SELECT CAST(:user AS text) AS clerk_user_id) d
        WHERE NOT {_LIVE_LINK}
        """,
        {"user": user, "links": json.dumps(links)},
    )
    return [(row["target_type"], row["target_id"]) for row in rows]


def rename(tx: Transaction, document_id: str, name: str) -> None:
    tx.execute(
        "UPDATE plugin_documents SET name = :name, updated_at = CURRENT_TIMESTAMP WHERE id = CAST(:id AS text)",
        {"id": document_id, "name": name},
    )


def release_links(tx: Transaction, user: str, target_type: str, target_id: str) -> int:
    params = {"user": user, "target_type": target_type, "target_id": target_id}
    # Serialize concurrent purges of different targets before checking for the last link.
    tx.query(
        f"""
        SELECT count(*) FROM (
            SELECT d.id FROM plugin_documents d
            WHERE d.clerk_user_id = CAST(:user AS text) AND {_HAS_TARGET}
            ORDER BY d.id FOR UPDATE OF d
        ) locked
        """,
        params,
    )
    tx.execute(
        f"""
        UPDATE plugin_documents d
        SET deleted_at = LEAST(COALESCE(d.deleted_at, {_CLAIM_CUTOFF}), {_CLAIM_CUTOFF})
        WHERE d.clerk_user_id = CAST(:user AS text) AND {_HAS_TARGET}
          AND NOT EXISTS (
              SELECT 1 FROM plugin_document_links l WHERE l.document_id = d.id
                AND (l.target_type, l.target_id) <> (:target_type, CAST(:target_id AS text))
          )
        """,
        params,
    )
    return tx.execute(
        """
        DELETE FROM plugin_document_links l USING plugin_documents d
        WHERE d.id = l.document_id AND d.clerk_user_id = CAST(:user AS text)
          AND l.target_type = :target_type AND l.target_id = CAST(:target_id AS text)
        """,
        params,
    )


def claimed_ids(tx: Transaction, user: str) -> list[str]:
    rows = tx.query(
        f"""
        SELECT id FROM plugin_documents
        WHERE clerk_user_id = CAST(:user AS text) AND deleted_at <= {_CLAIM_CUTOFF} ORDER BY id
        """,
        {"user": user},
    )
    return [row["id"] for row in rows]


def hidden_with(tx: Transaction, user: str, target_type: str, target_id: str) -> list[dict[str, Any]]:
    return tx.query(
        f"""
        SELECT d.kind, d.key FROM plugin_documents d
        WHERE d.clerk_user_id = CAST(:user AS text) AND {_HAS_TARGET} AND d.deleted_at IS NULL AND NOT {_LINKS_LIVE}
        """,
        {"user": user, "target_type": target_type, "target_id": target_id},
    )


def follow_merge(tx: Transaction, user: str, source_id: str, target_id: str) -> None:
    tx.execute(
        """
        INSERT INTO plugin_document_links (document_id, target_type, target_id, merged_from)
        SELECT d.id, 'point', CAST(:target_id AS text), CAST(:source_id AS text)
        FROM plugin_documents d JOIN plugin_document_links l ON l.document_id = d.id
        WHERE d.clerk_user_id = CAST(:user AS text) AND l.target_type = 'point' AND l.target_id = CAST(:source_id AS text)
        ON CONFLICT DO NOTHING
        """,
        {"user": user, "source_id": source_id, "target_id": target_id},
    )


def undo_merge(tx: Transaction, user: str, source_id: str, target_id: str) -> None:
    tx.execute(
        """
        DELETE FROM plugin_document_links l USING plugin_documents d
        WHERE d.id = l.document_id AND d.clerk_user_id = CAST(:user AS text) AND l.target_type = 'point'
          AND l.target_id = CAST(:target_id AS text) AND l.merged_from = CAST(:source_id AS text)
        """,
        {"user": user, "source_id": source_id, "target_id": target_id},
    )


def all_documents(tx: Transaction, user: str) -> list[dict[str, Any]]:
    return _documents(
        tx,
        f"""
        SELECT d.*, {_LINKS} FROM plugin_documents d
        WHERE d.clerk_user_id = CAST(:user AS text) ORDER BY d.kind, d.key
        """,
        {"user": user},
    )
