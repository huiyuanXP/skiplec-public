"""User-owned plugin documents. Artifact versions hold content, the index holds current links."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterator
from typing import Any
from uuid import uuid4

from app.auth.dependencies import CurrentUser
from app.kernel import artifacts, plugin_registry
from app.kernel import operations as ops
from app.kernel.history_usage import StoredFiles
from app.kernel.rewind_registry import register_rewind_prefix
from app.notes.trash_store import _transaction
from app.persistence import plugin_documents as index
from app.shared.document_ownership import is_valid_document_id
from app.shared.path_helper import StorageReadError

Row = dict[str, Any]


def _workspace(username: str) -> str:
    return f"users/{username}/plugin_documents"


def _links(row: Row | None) -> set[index.Link]:
    return {(link["type"], link["id"]) for link in row["links"]} if row else set()


def _parse(link: str) -> index.Link:
    target, _, identifier = link.partition(":")
    return target, identifier


def _summary_links(row: Row) -> list[str]:
    return [f"{target}:{identifier}" for target, identifier in sorted(_links(row))]


def _summary(row: Row, artifact: artifacts.Artifact | None = None) -> Row:
    _, plugin_id, collection = row["kind"].split(".")
    return dict(
        id=row["id"], plugin_id=plugin_id, collection=collection, key=row["key"],
        title=row["name"], links=_summary_links(row),
        version=artifact.version if artifact else row["version"],
        size=(artifact.content_ref or {})["size"] if artifact else row["size"],
        created_at=row["created_at"], updated_at=row["updated_at"],
    )


def list_documents(caller: ops.OperationCaller, *, plugin_id: str | None, link: str | None, **filters: Any) -> Row:
    if caller.plugin_id is not None:
        if plugin_id is not None and plugin_id != caller.plugin_id:
            raise ops.OperationError("forbidden", 403, "A plugin can only list its own documents")
        plugin_id = caller.plugin_id
    with _transaction() as tx:
        rows, total = index.list_documents(
            tx, caller.user.clerk_user_id, _workspace(caller.user.username),
            plugin_id=plugin_id, link=_parse(link) if link else None, **filters,
        )
    return {"documents": [_summary(row) for row in rows], "total": total}


def find(user_id: str, document_id: str) -> Row | None:
    with _transaction() as tx:
        return index.find(tx, user_id, document_id)


def _read(username: str, row: Row, version: int | None = None) -> tuple[artifacts.Artifact, Row]:
    store = artifacts.get_artifact_store()
    artifact = store.get(_workspace(username), row["kind"], row["key"], version)
    if artifact is None:
        if version is not None:
            raise ops.not_found("Plugin document version not found")
        raise StorageReadError("Missing plugin document head")
    content = store.read_json(artifact)
    if not isinstance(content, dict) or content.keys() != {"title", "markdown", "data"}:
        raise StorageReadError("Could not read plugin document")
    return artifact, content


def get(username: str, row: Row, version: int | None = None) -> Row:
    artifact, content = _read(username, row, version)
    return _summary(row, artifact) | content


def history(username: str, row: Row, limit: int, offset: int) -> Row:
    page = artifacts.get_artifact_store().history_page(
        _workspace(username), row["kind"], row["key"], limit=limit + 1, offset=offset
    )
    versions = []
    for item in page[:limit]:
        ref = item.content_ref or {}
        versions.append(dict(version=item.version, title=ref["metadata"]["title"], size=ref["size"],
                             created_at=item.created_at, status=item.status))
    return {"versions": versions, "has_more": len(page) > limit}


def export(username: str, row: Row, format: str) -> Row:
    _, content = _read(username, row)
    name = re.sub(r"[/\\\x00-\x1f\x7f-\x9f]", "", content["title"]).strip() or row["key"]
    if format == "markdown":
        return dict(file_name=f"{name}.md", media_type="text/markdown", content=content["markdown"])
    text = json.dumps(content | {"links": _summary_links(row)}, ensure_ascii=False)
    return dict(file_name=f"{name}.json", media_type="application/json", content=text)


def _by_key(user: CurrentUser, kind: str, key: str) -> Row | None:
    with _transaction() as tx:
        return index.find_by_key(tx, user.clerk_user_id, kind, key)


def current_markdown(user: CurrentUser, kind: str, key: str) -> str:
    row = _by_key(user, kind, key)
    return _read(user.username, row)[1]["markdown"] if row and row["visible"] else ""


class _Rejected(artifacts.ArtifactStoreError):
    def __init__(self, error: ops.OperationError, current: Row | None = None) -> None:
        super().__init__(str(error.detail))
        self.error = error
        self.current = current


def _in_trash() -> _Rejected:
    return _Rejected(ops.OperationError("conflict", 409, "Document is in the trash", details={"reason": "in_trash"}))


def put(user: CurrentUser, kind: str, key: str, content: Row, links: list[str], base_version: int) -> Row:
    from app.kernel.note_source import UserNoteSource

    row = _by_key(user, kind, key)
    wanted = {_parse(link) for link in links}
    source = UserNoteSource(user, strict=True)
    for target, identifier in sorted(wanted - _links(row)):
        if target == "note" and (not is_valid_document_id(identifier) or source.note(identifier) is None):
            raise ops.not_found(f"Link not found: note:{identifier}")
    return _write(user, kind, key, row, content, wanted, base_version)


def rewind(user: CurrentUser, row: Row, version: int, base_version: int) -> Row:
    _, content = _read(user.username, row, version)
    return _write(user, row["kind"], row["key"], row, content, None, base_version)


def _write(user: CurrentUser, kind: str, key: str, row: Row | None, content: Row,
           wanted: set[index.Link] | None, base_version: int) -> Row:
    owner, workspace = user.clerk_user_id, _workspace(user.username)
    document_id = row["id"] if row else uuid4().hex
    saved: Row = {}

    def unchanged(current: Row | None) -> Row | None:
        if not current or not current["visible"] or (wanted is not None and wanted != _links(current)):
            return None
        head, previous = _read(user.username, current)
        # JSON distinguishes booleans from numbers even when Python considers them equal.
        if json.dumps(previous, sort_keys=True) == json.dumps(content, sort_keys=True):
            return _summary(current, head)
        return None

    if result := unchanged(row):
        return result

    def guard(tx: index.Transaction) -> None:
        current = index.find_by_key(tx, owner, kind, key, lock=True)
        if current and not current["visible"]:
            raise _in_trash()
        heads = tx.query(
            "SELECT version FROM artifact_heads WHERE workspace = :workspace AND kind = :kind AND key = CAST(:key AS text)",
            {"workspace": workspace, "kind": kind, "key": key},
        )
        version = int(heads[0]["version"]) if heads else 0
        if version != base_version or (current and current["id"] != document_id) or (row and not current):
            error = ops.OperationError("conflict", 409, "Document changed", details={"server_version": version})
            raise _Rejected(error, current)
        existing = _links(current)
        links = existing if wanted is None else wanted
        dead = index.dead_links(tx, owner, sorted(links - existing))
        if dead:
            raise _Rejected(ops.not_found(f"Link not found: {':'.join(dead[0])}"))
        index.save(tx, owner, document_id=document_id, kind=kind, key=key, name=content["title"], links=sorted(links))
        updated = index.find(tx, owner, document_id)
        if not updated or not updated["visible"]:
            raise _in_trash()
        plugin = plugin_registry.get_plugin(kind.split(".")[1])
        if plugin is not None:
            titles = {lang: entry["title"] for lang, entry in plugin.text.items() if entry.get("title")}
            if titles:
                index.save_titles(tx, plugin.id, titles)
        saved.update(updated)

    try:
        artifact = artifacts.get_artifact_store().put_json(
            workspace, kind, key, content, guard=guard, metadata={"document_id": document_id, "title": content["title"]}
        )
    except _Rejected as exc:
        # A concurrent copy of this request may have committed between the initial lookup and the lock.
        if exc.current and (row is None or exc.current["id"] == document_id) and (result := unchanged(exc.current)):
            return result
        raise exc.error from exc
    return _summary(saved, artifact)


def _rename(workspace: str, artifact: artifacts.Artifact) -> None:
    metadata = (artifact.content_ref or {})["metadata"]
    with _transaction() as tx:
        index.rename(tx, metadata["document_id"], metadata["title"])


register_rewind_prefix("plugin.", _rename)


def restorable(user_id: str, document_id: str) -> bool:
    row = find(user_id, document_id)
    return bool(row and row["links_live"])


def purge(username: str, user_id: str, document_id: str) -> bool:
    row = find(user_id, document_id)
    if not row:
        return False
    artifacts.purge_artifact_kind(_workspace(username), row["kind"], key=row["key"])
    return True


def trash_files(stored: StoredFiles, username: str, user_id: str, kind: str, item_id: str) -> dict[str, int]:
    targets = {"note": "note", "knowledge_point": "point", "course": "course"}
    if kind == "plugin_document":
        row = find(user_id, item_id)
        rows = [row] if row else []
    elif kind in targets:
        with _transaction() as tx:
            rows = index.hidden_with(tx, user_id, targets[kind], item_id)
    else:
        return {}
    root = os.path.join(artifacts.workspace_root(_workspace(username)), artifacts.ARTIFACTS_DIR, "structured")
    trees = (stored.tree(os.path.join(root, doc["kind"], doc["key"])) for doc in rows)
    return {path: size for tree in trees for path, size in tree.items()}


def export_files(username: str, user_id: str) -> Iterator[tuple[str, str]]:
    with _transaction() as tx:
        rows = index.all_documents(tx, user_id)
    for row in rows:
        _, plugin, collection = row["kind"].split(".")
        path = f"plugin_documents/{plugin}/{collection}/{row['key']}"
        _, content = _read(username, row)
        yield f"{path}.md", content["markdown"]
        content.update(links=_summary_links(row), deleted=row["deleted_at"] is not None)
        yield f"{path}.json", json.dumps(content, ensure_ascii=False)
