"""Trash kind registry shared by the kernel and the notes trash store.

The kernel owns the registration surface; built-in kinds register at startup from
``app.notes.trash_kinds``. Each kind declares where its trash state lives and the
purge handler that permanently removes one item.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

PurgeHandler = Callable[[str | None, str, str], bool]


class UnknownTrashKind(ValueError):
    """No registered trash kind has that name."""


@dataclass(frozen=True)
class TrashKindSpec:
    """Where one trashable kind keeps its trash state."""

    name: str
    table: str
    id_column: str
    name_column: str | None = None
    keeps_updated_at: bool = False
    kind_value: str | None = None
    marker: bool = False
    artifact: bool = False


_KINDS: dict[str, TrashKindSpec] = {}
_PURGE: dict[str, PurgeHandler] = {}


def register_trash_kind(spec: TrashKindSpec) -> TrashKindSpec:
    """Register one trash kind; re-registering the same spec is a no-op."""
    existing = _KINDS.get(spec.name)
    if existing is not None:
        if existing != spec:
            raise ValueError(f"Trash kind {spec.name!r} is already registered with another spec")
        return existing
    _KINDS[spec.name] = spec
    return spec


def register_trash_purge(kind: str, handler: PurgeHandler) -> None:
    """Attach the permanent-delete handler for a registered kind."""
    if kind not in _KINDS:
        raise UnknownTrashKind(kind)
    _PURGE[kind] = handler


def get_trash_kind(kind: str) -> TrashKindSpec | None:
    return _KINDS.get(kind)


def require_trash_kind(kind: str) -> TrashKindSpec:
    spec = _KINDS.get(kind)
    if spec is None:
        raise UnknownTrashKind(kind)
    return spec


def trash_kind_names() -> tuple[str, ...]:
    return tuple(_KINDS)


def get_trash_purge_handler(kind: str) -> PurgeHandler | None:
    return _PURGE.get(kind)


def reset_trash_kinds() -> None:
    """Test helper: clear the registry so registration can be rechecked."""
    _KINDS.clear()
    _PURGE.clear()
