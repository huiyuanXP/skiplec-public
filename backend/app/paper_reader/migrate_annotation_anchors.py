"""One-time migration of Lens highlights from DOM paths to positions in the parsed paper.

    python -m app.paper_reader.migrate_annotation_anchors [--username NAME ...] [--apply]

A stored entry with `anchor.start/end = {path, offset}` gets the anchor of `lens_schemas`: its quote
is looked up in the source text of the blocks it names, or in their translations. A quote without
exactly one match keeps its text and note and gets `anchor: null`. Without `--apply` the run only
reads and prints the counts per paper. Entries in the current format stay as they are, so the run can
be repeated.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.chat.service import conversation_service
from app.shared.path_helper import UniversalFileHandler

from .annotation_locator import (
    PaperText,
    PaperTextUnavailable,
    anchor_is_current,
    block_source_text,
    load_paper_text,
    locate,
    point_text,
)
from .lens_schemas import LensWorkspace
from .lens_service import get_lens_workspace_path, locked_lens, read_paper_created_at
from .storage_service import list_paper_reader_documents
from .upload_schemas import PaperReaderDocumentItem

__all__ = [
    "Counts",
    "PaperText",
    "PaperTextUnavailable",
    "block_source_text",
    "load_paper_text",
    "locate",
    "main",
    "migrate_document",
    "migrate_paper",
    "point_text",
]


def _is_current(annotation: dict[str, Any]) -> bool:
    return "anchor" in annotation and anchor_is_current(annotation["anchor"])


@dataclass(frozen=True)
class Counts:
    migrated: int = 0
    lost: int = 0
    skipped: int = 0

    def __add__(self, other: Counts) -> Counts:
        return Counts(self.migrated + other.migrated, self.lost + other.lost, self.skipped + other.skipped)

    def __str__(self) -> str:
        return f"migrated={self.migrated} lost={self.lost} skipped={self.skipped}"


def migrate_document(document: dict[str, Any], paper: PaperText) -> tuple[dict[str, Any], Counts]:
    """The next version of a stored document; everything but the outdated anchors is carried over."""
    counts = Counts()
    annotations = []
    for annotation in document["workspace"].get("annotations", []):
        if _is_current(annotation):
            counts += Counts(skipped=1)
        else:
            anchor = locate(annotation, paper)
            annotation = {**annotation, "anchor": anchor}
            counts += Counts(migrated=1) if anchor else Counts(lost=1)
        annotations.append(annotation)
    migrated = {
        **document,
        "version": int(document["version"]) + 1,
        "updated_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "workspace": {**document["workspace"], "annotations": annotations},
    }
    LensWorkspace.model_validate(migrated["workspace"])
    return migrated, counts


def _read_document(username: str, task_id: str) -> dict[str, Any] | None:
    raw = UniversalFileHandler.read_current_file(get_lens_workspace_path(username, task_id))
    return None if raw is None else json.loads(raw)


def migrate_paper(username: str, item: PaperReaderDocumentItem, *, apply: bool) -> Counts | None:
    """Migrate one paper's workspace; None when it has none."""
    document = _read_document(username, item.task_id)
    if document is None:
        return None
    annotations = document["workspace"].get("annotations", [])
    if all(_is_current(annotation) for annotation in annotations):
        return Counts(skipped=len(annotations))
    paper = load_paper_text(username, item)
    if not apply:
        return migrate_document(document, paper)[1]
    with locked_lens(username, item.task_id):
        # Read again under the lock: the paper may have been deleted or replaced since.
        document = _read_document(username, item.task_id)
        if document is None:
            return None
        try:
            if read_paper_created_at(username, item.task_id) != item.created_at:
                return None
        except FileNotFoundError:
            return None
        migrated, counts = migrate_document(document, paper)
        if not counts.migrated and not counts.lost:
            return counts
        content = json.dumps(migrated, ensure_ascii=False)
        path = get_lens_workspace_path(username, item.task_id)
        if not UniversalFileHandler.write_file(path, content, require_s3_sync=True):
            raise RuntimeError("the workspace could not be stored")
    return counts


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Move Lens highlights to positions in the parsed paper.")
    parser.add_argument("--username", action="append", help="limit the run to this user; repeatable")
    parser.add_argument("--apply", action="store_true", help="write the result; without it the run only reads")
    args = parser.parse_args(argv)

    known = sorted({username for _, username in conversation_service.list_storage_owners()})
    selected = list(dict.fromkeys(args.username)) if args.username else known
    if unknown := [username for username in selected if username not in known]:
        parser.error(f"unknown user: {', '.join(unknown)}")

    total = Counts()
    failures = 0
    for username in selected:
        try:
            items = list_paper_reader_documents(username, include_trashed=True)
        except Exception as exc:
            failures += 1
            print(f"{username}: failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            continue
        for item in items:
            try:
                counts = migrate_paper(username, item, apply=args.apply)
            except Exception as exc:  # One damaged paper must not hold back the others.
                failures += 1
                print(f"{username}/{item.task_id}: failed: {type(exc).__name__}: {exc}", file=sys.stderr)
                continue
            if counts is not None:
                total += counts
                print(f"{username}/{item.task_id}: {counts}")
    print(f"{'applied' if args.apply else 'rehearsal'}: {total} failed={failures}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
