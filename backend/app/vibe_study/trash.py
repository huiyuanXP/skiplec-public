"""Vibe Study lifecycle and storage accounting for the shared trash."""

import json

from app.kernel.history_usage import StoredFiles
from app.notes import trash_store
from app.shared.logger import get_logger
from app.vibe_study.artifacts import DELETED_EXPLANATION_ID, TASK_ID, TreeScope, VibeArtifacts
from app.vibe_study.branches import change_trashed_branch
from app.vibe_study.deleted_explanations import purge as purge_explanation
from app.vibe_study.deleted_explanations import restore as restore_explanation

logger = get_logger(__name__)

__all__ = [
    "branch_files",
    "change_trashed_branch",
    "explanation_files",
    "note_files",
    "point_files",
    "purge_explanation",
    "purge_point",
    "register_turn_kind",
    "restore_explanation",
    "stop_note_turns",
]


def register_turn_kind() -> None:
    from app.agent_sessions.kinds import register_kind
    from app.vibe_study.turns import VibeStudyTurnKind

    register_kind(VibeStudyTurnKind())


def stop_note_turns(clerk_user_id: str, task_ids: set[str]) -> None:
    try:
        from app.vibe_study.requests import stop_turns

        stop_turns(clerk_user_id, task_ids)
    except Exception:
        logger.exception(
            "Failed to stop Vibe Study turns for trashed notes",
            extra={"event_domain": "trash", "event_action": "stop_study_turns", "event_outcome": "failure"},
        )


def purge_point(owner: str, point_id: str) -> None:
    VibeArtifacts(owner).delete_trees([point_id])


def point_files(stored: StoredFiles, owner: str, point_id: str) -> dict[str, int]:
    return stored.file(VibeArtifacts(owner)._tree_path(point_id, "point"))


def note_files(stored: StoredFiles, owner: str, task_id: str) -> dict[str, int]:
    if not TASK_ID.fullmatch(task_id):
        return {}
    artifacts = VibeArtifacts(owner)
    files = stored.file(artifacts._path("explanations", task_id, TASK_ID))
    files.update(stored.file(artifacts._path("retells", task_id, TASK_ID)))
    files.update(stored.file(artifacts._tree_path(task_id, "note")))
    return files


def explanation_files(stored: StoredFiles, owner: str, delete_id: str) -> dict[str, int]:
    return stored.file(VibeArtifacts(owner)._path("deleted_explanations", delete_id, DELETED_EXPLANATION_ID))


def branch_files(stored: StoredFiles, owner: str, clerk_user_id: str, item_id: str) -> dict[str, int]:
    with trash_store._transaction() as transaction:
        rows = transaction.query(
            """SELECT task_id, CAST(point_id AS text) AS point_id, node_id
            FROM study_branch_trash
            WHERE clerk_user_id = :user AND id = CAST(:id AS text)""",
            {"user": clerk_user_id, "id": item_id},
        )
    if not rows:
        return {}
    row = rows[0]
    scope: TreeScope = "note" if row["task_id"] else "point"
    tree_id = row["task_id"] or row["point_id"]
    artifacts = VibeArtifacts(owner)
    path = artifacts._tree_path(tree_id, scope)
    key = next(iter(stored.file(path)), None)
    if key is None:
        return {}
    document = artifacts.read_tree(tree_id, scope=scope)
    if document is None:
        return {}
    nodes = document["nodes"]
    if not isinstance(nodes, list):
        raise ValueError("Invalid study tree nodes")
    node_id = row["node_id"]
    removed = {node_id}
    changed = True
    while changed:
        changed = False
        for node in nodes:
            if not isinstance(node, dict):
                continue
            candidate = str(node.get("id") or "")
            if candidate and candidate not in removed and node.get("parent_id") in removed:
                removed.add(candidate)
                changed = True
    files: dict[str, int] = {}
    last = len(nodes) - 1
    for index, node in enumerate(nodes):
        if not isinstance(node, dict):
            continue
        node_id_value = str(node.get("id") or "")
        if node_id_value not in removed:
            continue
        size = len(json.dumps(node, ensure_ascii=False).encode("utf-8"))
        # Each array element but the last owns its ", " separator in the stored file.
        if index < last:
            size += len(", ")
        files[f"{key}#node:{node_id_value}"] = size
    return files
