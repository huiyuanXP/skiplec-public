"""Account storage inventory shared by history and trash measurements."""

from __future__ import annotations

import os
import stat
from bisect import bisect_left
from collections import Counter
from typing import TYPE_CHECKING

from app.auth.account_data_scope import local_storage_roots, object_storage_prefixes
from app.kernel.artifacts import (
    Artifact,
    _content_abs_path,
    _reference_abs_path,
    get_artifact_store,
    projection_file,
    protected_version_ids,
    workspace_root,
)
from app.shared import path_helper, storage_utils
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service

if TYPE_CHECKING:
    from app.learning.explanations import EarlierExplanation
    from app.notes.trash_store import TrashedItem


def _local_files(username: str) -> dict[str, int]:
    sizes: dict[str, int] = {}
    roots = {os.path.abspath(root) for root, _ in local_storage_roots(path_helper.get_data_dir(), username)}
    pending = list(roots)
    while pending:
        path = pending.pop()
        try:
            info = os.lstat(path)
            if stat.S_ISREG(info.st_mode):
                sizes[path] = info.st_size
            elif stat.S_ISDIR(info.st_mode) and (path in roots or os.path.basename(path) != "exports"):
                with os.scandir(path) as entries:
                    pending.extend(entry.path for entry in entries)
        except FileNotFoundError:
            # A concurrent purge may remove a child between listing and stat.
            continue
    return sizes


class StoredFiles:
    """One strict snapshot of an account's files, indexed by physical storage key."""

    def __init__(self, sizes: dict[str, int], *, object_storage: bool) -> None:
        self._sizes = sizes
        self._keys = sorted(sizes)
        self._object_storage = object_storage

    @classmethod
    def load(cls, username: str) -> StoredFiles:
        if not storage_utils.use_object_storage():
            return cls(_local_files(username), object_storage=False)

        storage = S3Service()
        sizes: dict[str, int] = {}
        prefixes = object_storage_prefixes(username)
        for prefix in prefixes:
            if any(prefix != parent and prefix.startswith(parent) for parent in prefixes):
                continue
            for obj in storage.list_files_strict(prefix=prefix):
                size = obj["size"]
                if not isinstance(size, int) or size < 0:
                    raise ValueError(f"Invalid object size for {obj['name']}")
                sizes[obj["name"]] = size
        return cls(sizes, object_storage=True)

    def _candidates(self, path: str) -> list[str]:
        if not self._object_storage:
            return [os.path.abspath(path)]
        keys = UniversalFileHandler._s3_key_candidates(path)
        # Task purges also cover the singular task prefix outside users/.
        return keys + [key.removeprefix("users/") for key in keys if key.startswith("users/") and "/task/" in key]

    def file(self, path: str) -> dict[str, int]:
        return {key: self._sizes[key] for key in self._candidates(path) if key in self._sizes}

    def tree(self, path: str) -> dict[str, int]:
        files: dict[str, int] = {}
        for key in self._candidates(path):
            prefix = key.rstrip("/") + "/"
            for index in range(bisect_left(self._keys, prefix), len(self._keys)):
                candidate = self._keys[index]
                if not candidate.startswith(prefix):
                    break
                files[candidate] = self._sizes[candidate]
        return files


def _version_files(
    stored: StoredFiles, artifacts: list[Artifact], protected: set[str]
) -> dict[str, dict[str, int]]:
    """Charge only content and projections exclusive to removable versions."""
    current: set[str] = set()
    versions: dict[str, dict[str, int]] = {}
    for row in artifacts:
        ref = row.content_ref or {}
        if ref.get("type") == "reference":
            # A frame projection can also be a user's original file.
            current.update(stored.file(_reference_abs_path(row.workspace, ref)))
            continue
        files: dict[str, int] = {}
        if ref.get("type") in ("structured", "blob"):
            files.update(stored.file(_content_abs_path(row.workspace, ref)))
        if projection := projection_file(row):
            files.update(stored.file(os.path.join(workspace_root(row.workspace), projection)))
        if row.id in protected:
            current.update(files)
        else:
            versions[row.id] = files
    return {
        item: {key: size for key, size in files.items() if key not in current}
        for item, files in versions.items()
    }


class HistoryUsage:
    """The storage quota counts only the bytes held by earlier versions and the trash: files that current content references are excluded, and a shared file counts once."""

    def __init__(self, items: dict[str, dict[str, int]]) -> None:
        self._items = items
        self._refs = Counter(key for files in items.values() for key in files)
        self._parts: Counter[str] = Counter()
        self.bytes = 0
        sizes = {key: size for files in items.values() for key, size in files.items()}
        for key, size in sizes.items():
            path, marker, _ = key.rpartition("#")
            if marker:
                self._parts[path] += size
                if path in sizes:
                    continue
            self.bytes += size

    def drop(self, item: str, *, released: int = 0) -> None:
        """Update the union when an item loses its last reference."""
        exclusive = 0
        shared = False
        for key, size in self._items.pop(item, {}).items():
            self._refs[key] -= 1
            if self._refs[key]:
                shared = True
                continue
            path, marker, _ = key.rpartition("#")
            if marker:
                self._parts[path] -= size
                if self._refs[path]:
                    shared = True
                else:
                    exclusive += size
            else:
                exclusive += size - self._parts[key]
        # A trashed directory or document still covers the bytes until storage releases them.
        removed = max(exclusive, released) if shared else exclusive
        self.bytes = max(0, self.bytes - removed)


def measure_history(
    username: str, workspace: str | None, clerk_user_id: str | None, explanation_owner: str | None,
) -> tuple[HistoryUsage, list[Artifact | EarlierExplanation | TrashedItem]]:
    """Read a fresh inventory and the candidates it covers."""
    from app.learning.explanations import PointExplanations
    from app.notes import trash
    from app.notes.trash_store import get_trash_store

    store = get_artifact_store()
    targets = [workspace] if workspace is not None else store.list_workspaces_for_owner(username)
    rows = store.list_artifacts(targets)
    protected = protected_version_ids(rows, store.list_head_artifact_ids(targets))
    earlier: list[EarlierExplanation] = []
    explanations = PointExplanations(username)
    if explanation_owner is not None:
        earlier, complete = explanations.list_earlier(explanation_owner)
        if not complete:
            raise RuntimeError("Incomplete explanation history")
    stored = StoredFiles.load(username)
    items = _version_files(stored, rows, protected)
    candidates: list[Artifact | EarlierExplanation | TrashedItem] = [row for row in rows if row.id not in protected]
    if clerk_user_id is not None:
        for item in get_trash_store().list_items(clerk_user_id):
            items[f"trash:{item.kind}:{item.id}"] = trash.item_files(
                stored, clerk_user_id, username, item.kind, item.id
            )
            candidates.append(item)
    for entry in earlier:
        path = explanations.path(entry.explanation_key)
        key = next(iter(stored.file(path)), None)
        if key is None:
            raise RuntimeError("Missing explanation file in storage inventory")
        items[entry.id] = {f"{key}#{entry.id}@{entry.replaced_at}": entry.size}
        candidates.append(entry)
    return HistoryUsage(items), candidates
