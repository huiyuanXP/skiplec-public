"""Checkpoint and undo grouped highlight edits for notes and papers."""

from collections.abc import Callable
from dataclasses import dataclass
from uuid import uuid4

from pydantic import TypeAdapter, ValidationError

from app.kernel.artifacts import get_artifact_store

HIGHLIGHTS_KEY = "highlights"


class HighlightUndoUnavailable(RuntimeError):
    """The group or its required snapshots are unavailable."""


@dataclass(frozen=True)
class HighlightTrack:
    kind: str
    position_fields: frozenset[str]
    overlaps: Callable[[dict, dict], bool]
    snapshot: TypeAdapter


def _states(track: HighlightTrack, highlights: list[dict]) -> dict[str, dict]:
    # Text edits relocate anchors independently of user highlight edits.
    return {
        item["id"]: {key: value for key, value in item.items() if key not in track.position_fields}
        for item in highlights
    }


def record_change(
    workspace: str,
    track: HighlightTrack,
    before: list[dict],
    after: list[dict],
    *,
    username: str,
    group_id: str | None = None,
) -> str | None:
    if _states(track, before) == _states(track, after):
        return None

    store = get_artifact_store()

    def write(items: list[dict], group: str) -> None:
        store.put_json(
            workspace,
            track.kind,
            HIGHLIGHTS_KEY,
            items,
            writer_type="user",
            writer_id=username,
            producer="user",
            group_id=group,
        )

    head = store.head(workspace, track.kind, HIGHLIGHTS_KEY)
    # The sidecar may have moved anchors or a previous write may have reached only the store.
    if head is None or store.read_json(head, migrate=False) != before:
        write(before, uuid4().hex)
    group_id = group_id or uuid4().hex
    write(after, group_id)
    return group_id


def _snapshots(workspace: str, track: HighlightTrack, group_id: str) -> tuple[list[dict], list[dict]]:
    store = get_artifact_store()
    records = [
        record
        for record in store.list_group_checkpoints(workspace, group_id)
        if record.artifact_kind == track.kind and record.artifact_key == HIGHLIGHTS_KEY
    ]
    if not records:
        raise HighlightUndoUnavailable(group_id)

    def read(version: int | None) -> list[dict]:
        if version is None:
            raise HighlightUndoUnavailable(group_id)
        artifact = store.get(workspace, track.kind, HIGHLIGHTS_KEY, version)
        if artifact is None:
            raise HighlightUndoUnavailable(group_id)
        try:
            raw = store.read_text(artifact, strict=True)
            if raw is None:
                raise HighlightUndoUnavailable(group_id)
            # Apply the same defaults to historical records and the live document.
            entries = track.snapshot.validate_json(raw)
        except (UnicodeDecodeError, ValidationError) as exc:
            raise HighlightUndoUnavailable(group_id) from exc
        items = track.snapshot.dump_python(entries, mode="json", by_alias=True)
        if not all(isinstance(item.get("id"), str) for item in items):
            raise HighlightUndoUnavailable(group_id)
        if len({item["id"] for item in items}) != len(items):
            raise HighlightUndoUnavailable(group_id)
        return items

    records.sort(key=lambda record: record.version_after)
    return read(records[0].version_before), read(records[-1].version_after)


def undo_change(workspace: str, track: HighlightTrack, group_id: str, current: list[dict]) -> list[dict] | None:
    before, after = _snapshots(workspace, track, group_id)
    old, new, now = (_states(track, items) for items in (before, after, current))
    touched = {key for key in old.keys() | new.keys() if old.get(key) != new.get(key)}
    # Recolor and erase apply to the whole group, even after a segment was fully covered.
    groups = {item["group_id"] for item in before + after if item["id"] in touched and item.get("group_id")}
    if groups and any(
        now.get(key) != new.get(key)
        for states in (new, now)
        for key, item in states.items()
        if key not in touched and item.get("group_id") in groups
    ):
        return None

    additions = [item for item in current if item["id"] not in old and item["id"] not in new]
    if all(now.get(key) == old.get(key) for key in touched):
        # Redrawing replaces an id, which otherwise looks like a retried undo.
        missing = (item for item in after if item["id"] in touched and item["id"] not in now)
        if any(track.overlaps(item, other) for item in missing for other in additions):
            return None
        return current
    if any(now.get(key) != new.get(key) for key in touched):
        return None

    by_id = {item["id"]: item for item in current}
    result = []
    for item in before:
        key = item["id"]
        if key in touched:
            anchor = by_id.get(key, item)
            restored = old[key] | {field: anchor[field] for field in track.position_fields if field in anchor}
            if any(track.overlaps(restored, other) for other in additions):
                return None
            result.append(restored)
        elif key in by_id:
            result.append(by_id[key])
    return result + additions
