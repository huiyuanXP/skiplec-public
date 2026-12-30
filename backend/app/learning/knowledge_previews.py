"""Diffs shown before an agent changes knowledge points."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from difflib import unified_diff
from typing import Any, Literal
from uuid import UUID

from app.auth.dependencies import CurrentUser
from app.kernel import operations as ops
from app.kernel.proposals import ProposalPreview, preview
from app.learning.knowledge_change_operations import (
    BulkUpdatePoints,
    DeletePoints,
    MergePoints,
    RestorePoints,
    UndoChange,
)
from app.learning.knowledge_operations import CreatePoint, UpdatePoint
from app.learning.models import KnowledgeKind, KnowledgePoint
from app.learning.source_match import normalize_key

Notice = Literal["term_exists", "term_in_trash"]
MAX_BULK_SECTIONS = 20
MAX_TERM_LINES = 50
_KEEP = object()


def _kind_value(kind: KnowledgeKind | str | None) -> str:
    value = kind.value if isinstance(kind, KnowledgeKind) else kind
    return value or KnowledgeKind.CONCEPT.value


def _block(term: str, kind: KnowledgeKind | str | None, course: str | None, definition: str | None) -> str:
    lines = [term, f"kind: {_kind_value(kind)}"]
    if course:
        lines.append(f"course: {course}")
    return "\n".join(lines) + "\n\n" + (definition or "") + "\n"


def _diff(current: str, proposed: str) -> str:
    patch = unified_diff(
        current.splitlines(keepends=True),
        proposed.splitlines(keepends=True),
        fromfile="current",
        tofile="proposed",
    )
    return "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in patch)


def _course_names(clerk_user_id: str) -> dict[str, str]:
    from app.notes.course_store import get_course_store

    return {course.id: course.name for course in get_course_store().list_courses(clerk_user_id)}


def _course_label(course_id: str | None, names: dict[str, str]) -> str | None:
    if not course_id:
        return None
    return names.get(course_id, course_id)


def _point_block(
    point: KnowledgePoint,
    names: dict[str, str],
    *,
    term: Any = _KEEP,
    kind: Any = _KEEP,
    course_id: Any = _KEEP,
    definition: Any = _KEEP,
) -> str:
    return _block(
        point.term if term is _KEEP else term,
        point.kind if kind is _KEEP else kind,
        _course_label(point.course_id if course_id is _KEEP else course_id, names),
        point.definition if definition is _KEEP else definition,
    )


def _names_for(clerk_user_id: str, points: Iterable[KnowledgePoint]) -> dict[str, str]:
    if any(point.course_id for point in points):
        return _course_names(clerk_user_id)
    return {}


def _normalized_term(term: str) -> str:
    return " ".join(term.split())


def _canonical_id(raw_id: str) -> str | None:
    try:
        return str(UUID(raw_id))
    except ValueError:
        return None


def _canonical_ids(raw_ids: Iterable[str]) -> list[str]:
    ids = [_canonical_id(raw_id) for raw_id in raw_ids]
    return list(dict.fromkeys(point_id for point_id in ids if point_id is not None))


def _sections(diffs: Iterable[str], total: int) -> str:
    shown = [diff for diff in diffs if diff]
    if total > len(shown):
        shown.append(f"… +{total - len(shown)}")
    return "\n".join(shown)


@preview("knowledge.update")
def preview_update(request: UpdatePoint, target: str, caller: ops.OperationCaller) -> ProposalPreview | None:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    store = knowledge_backend.get_knowledge_store()
    point = store.get_point(clerk_user_id, target)
    if point is None:
        return None
    term = _normalized_term(request.term) if request.term is not None else point.term
    kind = request.kind if request.kind is not None else point.kind
    definition = request.definition if request.definition is not None else point.definition
    course_id = request.course_id if "course_id" in request.model_fields_set else point.course_id
    names = _course_names(clerk_user_id) if (point.course_id or course_id) else {}
    current = _point_block(point, names)
    proposed = _point_block(point, names, term=term, kind=kind, course_id=course_id, definition=definition)
    return ProposalPreview(_diff(current, proposed))


@preview("knowledge.create")
def preview_create(request: CreatePoint, target: str, caller: ops.OperationCaller) -> ProposalPreview:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    term = _normalized_term(request.term)
    kind = request.kind or KnowledgeKind.CONCEPT
    definition = request.definition or ""
    course_id = request.course_id
    store = knowledge_backend.get_knowledge_store()
    holder = store.term_holders(clerk_user_id, [normalize_key(term)]).get(normalize_key(term))
    ids = [course_id] + ([holder.point.course_id] if holder is not None else [])
    names = _course_names(clerk_user_id) if any(ids) else {}
    proposed = _block(term, kind, _course_label(course_id, names), definition)
    if holder is None:
        return ProposalPreview(_diff("", proposed))
    notice: Notice = "term_in_trash" if holder.trashed else "term_exists"
    current = _point_block(holder.point, names)
    return ProposalPreview(_diff(current, proposed), notice=notice)


@preview("knowledge.bulk_update")
def preview_bulk_update(
    request: BulkUpdatePoints, target: str, caller: ops.OperationCaller
) -> ProposalPreview:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    store = knowledge_backend.get_knowledge_store()
    points = store.get_points(clerk_user_id, _canonical_ids(request.ids))
    kind = request.kind
    course_given = "course_id" in request.model_fields_set
    course_id = request.course_id
    has_course = any(point.course_id for point in points) or (course_given and course_id is not None)
    names = _course_names(clerk_user_id) if has_course else {}
    changed: list[tuple[KnowledgePoint, KnowledgeKind, str | None]] = []
    for point in points:
        proposed_kind = kind if kind is not None else point.kind
        proposed_course = course_id if course_given else point.course_id
        if proposed_kind == point.kind and proposed_course == point.course_id:
            continue
        changed.append((point, proposed_kind, proposed_course))
    diffs = [
        _diff(
            _point_block(point, names),
            _point_block(point, names, kind=proposed_kind, course_id=proposed_course),
        )
        for point, proposed_kind, proposed_course in changed[:MAX_BULK_SECTIONS]
    ]
    return ProposalPreview(_sections(diffs, len(changed)))


def _term_lines(points: Sequence[KnowledgePoint], prefix: str, limit: int = MAX_TERM_LINES) -> str:
    resolved = list(points)
    lines = [f"{prefix} {point.term}" for point in resolved[:limit]]
    if len(resolved) > limit:
        lines.append(f"… +{len(resolved) - limit}")
    return "\n".join(lines)


@preview("knowledge.delete")
def preview_delete(request: DeletePoints, target: CurrentUser, caller: ops.OperationCaller) -> ProposalPreview:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    store = knowledge_backend.get_knowledge_store()
    points = store.get_points(clerk_user_id, _canonical_ids(request.ids))
    return ProposalPreview(_term_lines(points, "-"))


@preview("knowledge.restore")
def preview_restore(request: RestorePoints, target: CurrentUser, caller: ops.OperationCaller) -> ProposalPreview:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    store = knowledge_backend.get_knowledge_store()
    points = store.get_points(clerk_user_id, _canonical_ids(request.ids), trashed=True)
    return ProposalPreview(_term_lines(points, "+"))


@preview("knowledge.merge")
def preview_merge(
    request: MergePoints, target: tuple[str, str], caller: ops.OperationCaller
) -> ProposalPreview | None:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    target_id, source_id = target
    found = {
        point.id: point
        for point in knowledge_backend.get_knowledge_store().get_points(clerk_user_id, [target_id, source_id])
    }
    target_point = found.get(target_id)
    source_point = found.get(source_id)
    if target_point is None or source_point is None:
        return None
    names = _names_for(clerk_user_id, [target_point, source_point])
    target_block = _point_block(target_point, names)
    source_block = _point_block(source_point, names)
    return ProposalPreview(_diff(target_block + source_block, target_block))


def _undo_block(point: KnowledgePoint | None, fields: dict[str, str | None], names: dict[str, str]) -> str:
    def pick(key: str, fallback: Any) -> Any:
        return fields[key] if key in fields else fallback

    return _block(
        pick("term", point.term if point else ""),
        pick("kind", point.kind if point else KnowledgeKind.CONCEPT),
        _course_label(pick("course_id", point.course_id if point else None), names),
        pick("definition", point.definition if point else ""),
    )


@preview("knowledge.undo")
def preview_undo(request: UndoChange, target: CurrentUser, caller: ops.OperationCaller) -> ProposalPreview | None:
    from app.learning import knowledge_backend

    clerk_user_id = caller.user.clerk_user_id
    change = knowledge_backend.get_change_store().get(clerk_user_id, request.change_id)
    if change is None:
        return None
    if change.kind == "merge" or not change.points:
        return ProposalPreview(change.name)
    store = knowledge_backend.get_knowledge_store()
    shown = change.points[:MAX_BULK_SECTIONS]
    ids = _canonical_ids(item.point_id for item in shown)
    live = {point.id: point for point in store.get_points(clerk_user_id, ids)}
    trashed = {point.id: point for point in store.get_points(clerk_user_id, ids, trashed=True)}
    pairs = []
    for item in shown:
        key = _canonical_id(item.point_id)
        point = None if key is None else (live.get(key) or trashed.get(key))
        pairs.append((point, item.before, item.after))
    if any(
        (point.course_id if point else None) or before.get("course_id") or after.get("course_id")
        for point, before, after in pairs
    ):
        names = _course_names(clerk_user_id)
    else:
        names = {}
    diffs = [
        _diff(_undo_block(point, after, names), _undo_block(point, before, names))
        for point, before, after in pairs
    ]
    return ProposalPreview(_sections(diffs, len(change.points)))
