"""Per-kind hooks that apply a rewind's new artifact head to its file projection."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager

from app.kernel.artifacts import Artifact

RewindApplyHook = Callable[[str, Artifact], None]
RewindLockFactory = Callable[[str], AbstractContextManager[None]]

_HOOKS: dict[str, RewindApplyHook] = {}
_PREFIX_HOOKS: dict[str, RewindApplyHook] = {}
_LOCKS: dict[str, RewindLockFactory] = {}


def register_rewind_hook(
    kind: str,
    hook: RewindApplyHook,
    *,
    lock_factory: RewindLockFactory | None = None,
) -> None:
    """Register the projection hook and optional critical-section lock for one artifact kind."""
    _HOOKS[kind] = hook
    if lock_factory is not None:
        _LOCKS[kind] = lock_factory
    else:
        _LOCKS.pop(kind, None)


def register_rewind_prefix(prefix: str, hook: RewindApplyHook) -> None:
    _PREFIX_HOOKS[prefix] = hook


def rewind_hook_for(kind: str) -> RewindApplyHook | None:
    if kind in _HOOKS:
        return _HOOKS[kind]
    return next((hook for prefix, hook in _PREFIX_HOOKS.items() if kind.startswith(prefix)), None)


def rewind_lock_for(kind: str) -> RewindLockFactory | None:
    return _LOCKS.get(kind)


def is_rewindable_kind(kind: str) -> bool:
    return rewind_hook_for(kind) is not None


def apply_rewind_hooks(workspace: str, artifacts: Sequence[Artifact]) -> None:
    """Apply every written artifact head to its projection after the index commit."""
    for artifact in artifacts:
        hook = rewind_hook_for(artifact.kind)
        if hook is not None:
            hook(workspace, artifact)
