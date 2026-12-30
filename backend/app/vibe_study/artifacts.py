"""Persistent Vibe Study files in the owner's namespace, through `UniversalFileHandler`.

Each user's Vibe Study files group note explanations, note selections and point trees
in separate directories, so matching task and point ids remain independent.
Local disk and object storage behave the same, and the username fixes the tenant.
"""

from __future__ import annotations

import json
import os
import re
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Literal

from app.notes.note_helpers import _get_task_lock
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir

logger = get_logger(__name__)

ROOT_DIR = "vibe_study"
TASK_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
DELETED_EXPLANATION_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.[0-9a-f]{12}$")
POINT_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
TreeScope = Literal["point", "note"]

_DELETE_EVENT = {"event_domain": "vibe_study", "event_action": "delete_tree", "event_outcome": "failure"}


class ArtifactError(RuntimeError):
    """A Vibe Study file could not be read, saved or removed."""


def new_deleted_explanation_id(task_id: str) -> str:
    """A fresh deletion id for the note's deleted explanation snapshot."""
    if not TASK_ID.fullmatch(task_id):
        raise ArtifactError("Invalid note id")
    return f"{task_id}.{secrets.token_hex(6)}"


def deleted_explanation_task_id(delete_id: str) -> str:
    """The note's task id carried by a deleted explanation id; raises `ArtifactError` for an invalid id."""
    if not DELETED_EXPLANATION_ID.fullmatch(delete_id):
        raise ArtifactError("Invalid deleted explanation id")
    return delete_id.rsplit(".", 1)[0]


@contextmanager
def locked_explanation(username: str, task_id: str) -> Iterator[None]:
    """Serialize explanation read-merge-write, deletion and purge for one note across processes."""
    with _get_task_lock(username, f"explanation:{task_id}"), named_lock(f"explanation:{username}:{task_id}"):
        yield


@contextmanager
def locked_retells(username: str, task_id: str) -> Iterator[None]:
    """Serialize retell read-merge-write for one note across processes."""
    with _get_task_lock(username, f"retell:{task_id}"), named_lock(f"retell:{username}:{task_id}"):
        yield


class VibeArtifacts:
    """Files of one user; the username fixes the namespace."""

    def __init__(self, username: str) -> None:
        self._username = username

    def _path(self, kind: str, key: str, pattern: re.Pattern[str]) -> str:
        if not pattern.fullmatch(key):
            raise ValueError(f"Invalid {kind} key: {key!r}")
        return os.path.join(get_user_app_dir(self._username, os.path.join(ROOT_DIR, kind)), f"{key}.json")

    def _read(self, path: str) -> dict[str, Any] | None:
        try:
            raw = UniversalFileHandler.read_file(path, strict=True)
            if raw is None:
                return None
            loaded = json.loads(raw)
            if not isinstance(loaded, dict):
                raise ValueError("Expected a JSON object")
            return loaded
        except Exception as exc:
            logger.warning(
                "Unreadable Vibe Study file",
                extra={"event_domain": "vibe_study", "event_action": "read", "event_outcome": "failure"},
            )
            raise ArtifactError("Failed to read the Vibe Study file") from exc

    def _write(self, path: str, document: dict[str, Any]) -> None:
        if not UniversalFileHandler.write_file(path, json.dumps(document, ensure_ascii=False), require_s3_sync=True):
            raise ArtifactError("Failed to store the Vibe Study file")

    def read_explanation(self, task_id: str) -> dict[str, Any] | None:
        if not TASK_ID.fullmatch(task_id):
            return None
        return self._read(self._path("explanations", task_id, TASK_ID))

    def write_explanation(self, task_id: str, document: dict[str, Any]) -> None:
        self._write(self._path("explanations", task_id, TASK_ID), document)

    def _delete_file(self, path: str, message: str) -> None:
        try:
            removed = UniversalFileHandler.remove(path, strict=True)
        except Exception as exc:
            raise ArtifactError(message) from exc
        if not removed:
            raise ArtifactError(message)

    def delete_explanation(self, task_id: str) -> None:
        """Remove the stored explanation of a note (trash purge)."""
        if not TASK_ID.fullmatch(task_id):
            raise ArtifactError("Invalid note id")
        self._delete_file(self._path("explanations", task_id, TASK_ID), "Failed to delete the Vibe Study explanation")

    def read_deleted_explanation(self, delete_id: str) -> dict[str, Any] | None:
        if not DELETED_EXPLANATION_ID.fullmatch(delete_id):
            return None
        return self._read(self._path("deleted_explanations", delete_id, DELETED_EXPLANATION_ID))

    def write_deleted_explanation(self, delete_id: str, document: dict[str, Any]) -> None:
        self._write(self._path("deleted_explanations", delete_id, DELETED_EXPLANATION_ID), document)

    def delete_deleted_explanation(self, delete_id: str) -> None:
        """Remove one deleted explanation snapshot."""
        if not DELETED_EXPLANATION_ID.fullmatch(delete_id):
            raise ArtifactError("Invalid deleted explanation id")
        self._delete_file(
            self._path("deleted_explanations", delete_id, DELETED_EXPLANATION_ID),
            "Failed to delete the deleted Vibe Study explanation",
        )

    def read_retells(self, task_id: str) -> dict[str, Any] | None:
        if not TASK_ID.fullmatch(task_id):
            return None
        return self._read(self._path("retells", task_id, TASK_ID))

    def write_retells(self, task_id: str, document: dict[str, Any]) -> None:
        self._write(self._path("retells", task_id, TASK_ID), document)

    def delete_retells(self, task_id: str) -> None:
        """Remove the stored retellings of a note (trash purge)."""
        if not TASK_ID.fullmatch(task_id):
            raise ArtifactError("Invalid note id")
        self._delete_file(self._path("retells", task_id, TASK_ID), "Failed to delete the Vibe Study retellings")

    def delete_note_tree(self, task_id: str) -> None:
        """Remove the study tree of a note (trash purge)."""
        if not TASK_ID.fullmatch(task_id):
            raise ArtifactError("Invalid note id")
        self._delete_file(self._tree_path(task_id, "note"), "Failed to delete the Vibe Study note tree")

    def _tree_path(self, key: str, scope: TreeScope) -> str:
        if scope == "note":
            return self._path("note_trees", key, TASK_ID)
        return self._path("trees", key, POINT_ID)

    def read_tree(self, key: str, *, scope: TreeScope = "point") -> dict[str, Any] | None:
        return self._read(self._tree_path(key, scope))

    def write_tree(self, key: str, document: dict[str, Any], *, scope: TreeScope = "point") -> None:
        self._write(self._tree_path(key, scope), document)

    def delete_trees(self, point_ids: list[str]) -> None:
        """Remove the trees of knowledge points that no longer exist.

        A tree that cannot be removed is unreachable (its point is gone) and is logged.
        """
        for point_id in point_ids:
            path = self._tree_path(point_id, "point")
            try:
                removed = UniversalFileHandler.remove(path, strict=True)
            except Exception:
                removed = False
                logger.exception("Vibe Study tree removal raised", extra=_DELETE_EVENT)
            if not removed:
                logger.warning("Vibe Study tree was not removed", extra=_DELETE_EVENT)
