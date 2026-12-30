"""Prerequisite-edge validation shared by every prerequisite graph (courses, knowledge points).

An edge `node -> prerequisite` means the node requires the prerequisite. Edges are logical
dependencies only; display order lives in each owner's own `sort_order`.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping


class PrerequisiteError(ValueError):
    """A prerequisite write would break the DAG; `code` is `unknown_node`, `self_loop` or `cycle`."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def validate_prerequisites(
    node_id: str,
    prerequisite_ids: Collection[str],
    *,
    known_ids: Collection[str],
    existing: Mapping[str, Collection[str]],
    subject: str = "node",
) -> None:
    """Validate replacing the prerequisites of `node_id` with `prerequisite_ids`.

    `known_ids` are the nodes owned by the caller; `existing` maps each node to its current
    prerequisites; `subject` names the kind of node in error messages. The edges stored for
    `node_id` are being replaced, so a walk never expands them. Raises `PrerequisiteError` on
    an unknown node, a self-loop, or a cycle.
    """
    if node_id not in known_ids:
        raise PrerequisiteError("unknown_node", f"{subject.capitalize()} not found")
    if node_id in prerequisite_ids:
        raise PrerequisiteError("self_loop", f"A {subject} cannot be its own prerequisite")
    if any(prerequisite not in known_ids for prerequisite in prerequisite_ids):
        raise PrerequisiteError("unknown_node", f"Prerequisite {subject} not found")

    # Walk "requires" edges from each new prerequisite; reaching node_id closes a cycle.
    visited: set[str] = set()
    stack = list(prerequisite_ids)
    while stack:
        current = stack.pop()
        if current == node_id:
            raise PrerequisiteError("cycle", "These prerequisites would create a cycle")
        if current in visited:
            continue
        visited.add(current)
        stack.extend(existing.get(current, ()))
