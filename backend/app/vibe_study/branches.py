"""Append turn answers to a complete study tree and hide trashed subtrees until restore or purge."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import ValidationError

from app.kernel.artifacts import FileArtifactError
from app.learning.models import KnowledgePoint
from app.learning.service import KnowledgeService, PointNotFoundError
from app.notes.note_helpers import _get_task_lock
from app.notes.share_helpers import find_note_file
from app.notes.trash_store import _WITHIN_RETENTION, _transaction
from app.vibe_study.artifacts import (
    TASK_ID,
    TreeScope,
    VibeArtifacts,
    locked_explanation,
    locked_retells,
)
from app.vibe_study.deleted_explanations import purge_all_of_note
from app.vibe_study.schemas import (
    MAX_DEPTH,
    MAX_FOLLOW_UPS,
    MAX_NODES,
    BranchDeletion,
    BranchInput,
    BranchNode,
    CardAnswer,
    FollowInput,
    FollowUp,
    StoredTree,
)

THREAD_ANSWER_CHARS = 1500


def note_text(username: str, task_id: str) -> str:
    note = find_note_file(username, task_id, strict=True) if TASK_ID.fullmatch(task_id) else None
    if note is None:
        raise HTTPException(status_code=404, detail="Note not found")
    return note[2]


def owned_point(clerk_user_id: str, service: KnowledgeService, point_id: str) -> KnowledgePoint:
    """The learner's live point; anyone else's answers 404, exactly like a missing one."""
    try:
        return service.get_point(clerk_user_id, str(UUID(point_id))).view.point
    except (ValueError, PointNotFoundError):
        raise HTTPException(status_code=404, detail="Knowledge point not found") from None


def _subtrees(nodes: list[BranchNode], roots: set[str]) -> set[str]:
    """Parents precede their children in a validated tree."""
    included = roots.copy()
    for node in nodes:
        if node.parent_id in included:
            included.add(node.id)
    return included


def _owner_column(scope: TreeScope) -> str:
    return "task_id" if scope == "note" else "point_id"


@contextmanager
def _transaction_for_tree(clerk_user_id: str, scope: TreeScope, key: str) -> Iterator[Any]:
    with _transaction() as tx:
        # Data API accepts an integer result for the lock query; the lock function itself returns void.
        tx.execute(
            "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(:identity, 0))",
            {"identity": f"vibe:{clerk_user_id}:{scope}:{key}"},
        )
        yield tx


class StudyTree:
    def __init__(self, tx: Any, artifacts: VibeArtifacts, clerk_user_id: str, scope: TreeScope, key: str) -> None:
        self.tx = tx
        self.artifacts = artifacts
        self.clerk_user_id = clerk_user_id
        self.scope = scope
        self.key = key
        stored = artifacts.read_tree(key, scope=scope)
        if stored is None:
            stored = {"version": 0, "nodes": []}
        try:
            snapshot = StoredTree(note_scoped=scope == "note", version=stored["version"], nodes=stored["nodes"])
        except (KeyError, TypeError, ValidationError) as exc:
            raise FileArtifactError("Invalid stored study tree") from exc
        self.version = snapshot.version
        self.nodes = snapshot.nodes
        rows = tx.query(
            f"""SELECT id, node_id FROM study_branch_trash WHERE clerk_user_id = :user
            AND CAST({_owner_column(scope)} AS text) = CAST(:key AS text)""",
            {"user": clerk_user_id, "key": key},
        )
        self.markers = {row["node_id"]: row["id"] for row in rows}
        if not self.markers.keys() <= {node.id for node in self.nodes}:
            raise FileArtifactError("Stored study tree is missing a trashed branch")

    @property
    def visible(self) -> list[BranchNode]:
        hidden = _subtrees(self.nodes, set(self.markers))
        return [node for node in self.nodes if node.id not in hidden]

    @property
    def hidden_count(self) -> int:
        return len(self.nodes) - len(self.visible)

    @property
    def root_trashed(self) -> bool:
        return self.scope == "point" and bool(self.nodes) and self.nodes[0].id in self.markers

    def _require_version(self, expected: int) -> None:
        if self.version != expected:
            raise HTTPException(status_code=409, detail="The study tree changed since it was loaded")

    def _write(self, nodes: list[BranchNode]) -> None:
        document = {"version": self.version + 1, "nodes": [node.model_dump() for node in nodes]}
        self.artifacts.write_tree(self.key, document, scope=self.scope)
        self.version += 1
        self.nodes = nodes

    def _lineage(self, card_id: str | None) -> list[BranchNode]:
        if self.root_trashed:
            raise HTTPException(status_code=409, detail="Restore this branch from Trash to continue.")
        by_id = {node.id: node for node in self.visible}
        path: list[BranchNode] = []
        while card_id is not None:
            card = by_id.get(card_id)
            if card is None:
                raise HTTPException(status_code=409, detail="The card this request belongs to was deleted.")
            path.append(card)
            card_id = card.parent_id
        path.reverse()
        return path

    def thread_for(self, request: BranchInput | FollowInput) -> list[dict[str, str]]:
        """Include only exchanges leading to the selected answer, through the last reply for a follow-up."""
        if isinstance(request, FollowInput):
            path = self._lineage(request.card_id)
            stop = None
        else:
            path = self._lineage(request.parent_id)
            stop = request.anchor.turn_id or request.parent_id

        thread: list[dict[str, str]] = []
        for index, card in enumerate(path):
            thread.append({"anchor": card.question or card.anchor_text, "answer": card.answer[:THREAD_ANSWER_CHARS]})
            end = (path[index + 1].anchor_turn_id or card.id) if index + 1 < len(path) else stop
            if end == card.id:
                continue
            for turn in card.follow_ups:
                thread.append({"anchor": turn.question, "answer": turn.answer[:THREAD_ANSWER_CHARS]})
                if turn.id == end:
                    break
        return thread

    def with_reply(self, request: BranchInput | FollowInput, reply: CardAnswer) -> list[BranchNode]:
        """Validate an addition against the entire tree, including cards retained in Trash."""
        if isinstance(request, FollowInput):
            card = self._lineage(request.card_id)[-1]
            if len(card.follow_ups) >= MAX_FOLLOW_UPS:
                raise HTTPException(status_code=409, detail="This card is full. Select text to branch.")
            turn = FollowUp(**reply.model_dump(), question=request.question)
            updated = card.model_copy(update={"follow_ups": [*card.follow_ups, turn]})
            nodes = [updated if node.id == card.id else node for node in self.nodes]
        else:
            parent_id = request.parent_id
            if parent_id is None and self.scope == "point" and self.nodes:
                parent_id = self.nodes[0].id
            path = self._lineage(parent_id)
            if len(self.nodes) >= MAX_NODES:
                raise HTTPException(status_code=409, detail="This note has reached its branch limit.")
            if len(path) >= MAX_DEPTH:
                raise HTTPException(status_code=409, detail=f"Branches nest at most {MAX_DEPTH} levels")
            node = BranchNode(
                **reply.model_dump(),
                parent_id=parent_id,
                anchor_text=request.anchor.text,
                anchor_source=request.anchor.source,
                anchor_start=request.anchor.start,
                anchor_turn_id=request.anchor.turn_id,
                question=request.question,
            )
            nodes = [*self.nodes, node]
        try:
            return StoredTree(note_scoped=self.scope == "note", version=self.version, nodes=nodes).nodes
        except ValidationError as exc:
            raise HTTPException(status_code=409, detail="The update conflicts with stored study branches") from exc

    def add_reply(self, request: BranchInput | FollowInput, reply: CardAnswer) -> None:
        if any(node.id == reply.id or any(turn.id == reply.id for turn in node.follow_ups) for node in self.nodes):
            return
        self._write(self.with_reply(request, reply))

    def trash(self, node_id: str, base_version: int) -> BranchDeletion:
        self._require_version(base_version)
        node = next((node for node in self.visible if node.id == node_id), None)
        if node is None:
            raise HTTPException(status_code=404, detail="Study branch not found")
        trash_id = uuid4().hex
        self.tx.execute(
            f"""INSERT INTO study_branch_trash (id, clerk_user_id, {_owner_column(self.scope)}, node_id, name, deleted_at)
            VALUES (:id, :user, :key, :node, CAST(:name AS text), CURRENT_TIMESTAMP)""",
            {"id": trash_id, "user": self.clerk_user_id, "key": self.key, "node": node_id, "name": node.anchor_text[:160]},
        )
        self.markers[node_id] = trash_id
        self._write(self.nodes)
        return BranchDeletion(
            version=self.version, trash_id=trash_id, nodes=self.visible,
            root_trashed=self.root_trashed, hidden_count=self.hidden_count,
        )

    def restore(self, node_id: str) -> bool:
        node = next((node for node in self.nodes if node.id == node_id), None)
        if node is None or (node.parent_id and node.parent_id not in {card.id for card in self.visible}):
            raise HTTPException(status_code=409, detail="Restore the parent study branch first")
        if self.scope == "note" and self.tx.query(
            "SELECT 1 FROM note_trash WHERE clerk_user_id = :user AND task_id = CAST(:task AS text)",
            {"user": self.clerk_user_id, "task": self.key},
        ):
            raise HTTPException(status_code=409, detail="Restore the note first")
        removed = self.tx.execute(
            f"DELETE FROM study_branch_trash WHERE id = :id AND clerk_user_id = :user AND {_WITHIN_RETENTION}",
            {"id": self.markers[node_id], "user": self.clerk_user_id},
        )
        if not removed:
            return False
        self._write(self.nodes)
        return True

    def purge(self, node_id: str) -> None:
        removed = _subtrees(self.nodes, {node_id})
        self.tx.execute(
            f"""DELETE FROM study_branch_trash WHERE clerk_user_id = :user
            AND CAST({_owner_column(self.scope)} AS text) = CAST(:key AS text)
            AND node_id = ANY(string_to_array(:nodes, ','))""",
            {"user": self.clerk_user_id, "key": self.key, "nodes": ",".join(removed)},
        )
        kept = [node for node in self.nodes if node.id not in removed]
        self._write(kept)


@contextmanager
def open_tree(username: str, clerk_user_id: str, scope: TreeScope, key: str, *, purging: bool = False) -> Iterator[StudyTree]:
    lock_id = key if scope == "note" else f"vibe:point:{key}"
    try:
        with _get_task_lock(username, lock_id), _transaction_for_tree(clerk_user_id, scope, key) as tx:
            if scope == "note" and not purging:
                note_text(username, key)
            yield StudyTree(tx, VibeArtifacts(username), clerk_user_id, scope, key)
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def change_trashed_branch(username: str, clerk_user_id: str, item_id: str, *, restore: bool) -> bool:
    # Resolve the lock key before acquiring it, then check this exact deletion is still current.
    age_filter = f" AND {_WITHIN_RETENTION}" if restore else ""
    with _transaction() as tx:
        rows = tx.query(
            f"""SELECT task_id, CAST(point_id AS text) AS point_id, node_id FROM study_branch_trash
            WHERE clerk_user_id = :user AND id = CAST(:id AS text){age_filter}""",
            {"user": clerk_user_id, "id": item_id},
        )
    if not rows:
        return False
    row = rows[0]
    scope: TreeScope = "note" if row["task_id"] else "point"
    with open_tree(username, clerk_user_id, scope, row["task_id"] or row["point_id"], purging=not restore) as tree:
        if tree.markers.get(row["node_id"]) != item_id:
            return False
        if restore:
            return tree.restore(row["node_id"])
        tree.purge(row["node_id"])
        return True


def purge_note_study(username: str, clerk_user_id: str, task_id: str) -> None:
    """Called inside the note's existing purge lock; each artifact group holds its named lock."""
    artifacts = VibeArtifacts(username)
    valid_task_id = bool(TASK_ID.fullmatch(task_id))
    with locked_explanation(username, task_id):
        if valid_task_id:
            artifacts.delete_explanation(task_id)
        purge_all_of_note(username, clerk_user_id, task_id)
    with locked_retells(username, task_id):
        if valid_task_id:
            artifacts.delete_retells(task_id)
    with _transaction_for_tree(clerk_user_id, "note", task_id) as tx:
        tx.execute(
            "DELETE FROM study_branch_trash WHERE clerk_user_id = :user AND task_id = CAST(:task AS text)",
            {"user": clerk_user_id, "task": task_id},
        )
        if valid_task_id:
            artifacts.delete_note_tree(task_id)
