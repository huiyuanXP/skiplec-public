"""Shared message-tree rules for both chat persistence backends."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

_MICROSECOND = timedelta(microseconds=1)


class TreeParentError(ValueError):
    """A message parent is missing, foreign or would create a cycle."""


@dataclass(frozen=True)
class TreeMessage:
    """An existing stored message as the tree planner needs it."""

    id: str
    parent_id: str | None
    created_at: datetime


@dataclass(frozen=True)
class PlannedMessage:
    """A new message with its effective parent and server-clamped timestamp."""

    id: str
    parent_id: str | None
    created_at: datetime


@dataclass(frozen=True)
class InsertPlan:
    messages: list[PlannedMessage]
    latest_created_at: datetime | None


def _latest_id(nodes: dict[str, tuple[str | None, datetime]]) -> str | None:
    if not nodes:
        return None
    return max(nodes.items(), key=lambda item: (item[1][1], item[0]))[0]


def _creates_cycle(
    message_id: str,
    parent_id: str | None,
    nodes: dict[str, tuple[str | None, datetime]],
) -> bool:
    cursor = parent_id
    seen: set[str] = set()
    while cursor is not None:
        if cursor == message_id:
            return True
        if cursor in seen or cursor not in nodes:
            return False
        seen.add(cursor)
        cursor = nodes[cursor][0]
    return False


def plan_inserts(
    existing: Sequence[TreeMessage],
    incoming: Sequence[tuple[str, str | None, bool, datetime]],
) -> InsertPlan:
    """Resolve parent links and timestamps for `incoming` messages on top of `existing`.

    `incoming` entries are `(id, parent_id, parent_specified, created_at)`. A provided parent id links to
    an existing or earlier incoming message; an explicit null (`parent_specified=True`) starts a root
    branch; an omitted parent (`parent_specified=False`) continues from the latest message by time and
    id, which preserves old clients and imported browser history. Each child gets a timestamp strictly
    after its parent.
    """
    nodes: dict[str, tuple[str | None, datetime]] = {
        message.id: (message.parent_id, message.created_at) for message in existing
    }
    planned: list[PlannedMessage] = []
    for message_id, parent_id, parent_specified, created_at in incoming:
        if message_id in nodes:
            continue
        explicit = parent_id is not None or parent_specified
        if explicit:
            if parent_id is not None and parent_id not in nodes:
                raise TreeParentError("A message parent must be an earlier message of the same conversation")
            effective_parent = parent_id
        else:
            effective_parent = _latest_id(nodes)
        if _creates_cycle(message_id, effective_parent, nodes):
            raise TreeParentError("A message parent chain cannot form a cycle")
        timestamp = created_at
        if effective_parent is not None:
            parent_time = nodes[effective_parent][1]
            if timestamp <= parent_time:
                timestamp = parent_time + _MICROSECOND
        nodes[message_id] = (effective_parent, timestamp)
        planned.append(PlannedMessage(id=message_id, parent_id=effective_parent, created_at=timestamp))
    latest = max((message.created_at for message in planned), default=None)
    return InsertPlan(messages=planned, latest_created_at=latest)
