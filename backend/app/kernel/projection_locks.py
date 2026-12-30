"""Cross-process and in-process locks shared by artifact writers and rewind projections."""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager

from app.kernel.artifacts import workspace_for_task_folder
from app.persistence.locking import NamedLockTimeout, held_lock, named_lock

_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()


def _process_lock(name: str) -> threading.RLock:
    with _LOCKS_GUARD:
        lock = _LOCKS.get(name)
        if lock is None:
            lock = threading.RLock()
            _LOCKS[name] = lock
        return lock


def _lock_timeout_seconds() -> int:
    from app.notes.note_store import NOTE_LOCK_TIMEOUT_SECONDS

    return NOTE_LOCK_TIMEOUT_SECONDS


@contextmanager
def _timed_process_lock(name: str, timeout: int) -> Iterator[None]:
    lock = _process_lock(name)
    if not lock.acquire(timeout=timeout):
        raise NamedLockTimeout(name)
    try:
        yield
    finally:
        lock.release()


@contextmanager
def workspace_projection_lock(kind: str, workspace: str) -> Iterator[None]:
    """Serialize file/artifact projection of one kind in a workspace across processes."""
    name = f"artifact-projection:{kind}:{workspace}"
    timeout = _lock_timeout_seconds()
    with _timed_process_lock(name, timeout), named_lock(name, timeout=timeout):
        yield


@contextmanager
def folder_projection_lock(kind: str, task_folder: str) -> Iterator[None]:
    workspace = workspace_for_task_folder(task_folder)
    with workspace_projection_lock(kind, workspace):
        yield


@contextmanager
def paid_stage_lock(
    kind: str,
    task_folder: str,
    *,
    should_stop: Callable[[], bool] | None = None,
    wait: bool = True,
) -> Iterator[None]:
    """Serialize one paid stage of a task output directory across executors.

    Only one executor runs the paid calls for a given output directory at a time; a later
    executor acquires the lock after the earlier one wrote its checkpoint, reads that checkpoint,
    and decides whether another call is needed.
    """
    name = f"paid-stage:{kind}:{workspace_for_task_folder(task_folder)}"
    with held_lock(name, should_stop=should_stop, wait=wait):
        yield


def workspace_owner_task(workspace: str) -> tuple[str, str] | None:
    normalized = workspace.replace("\\", "/").strip("/")
    parts = normalized.split("/")
    if len(parts) == 4 and parts[0] == "users" and parts[2] == "tasks":
        return parts[1], parts[3]
    return None
