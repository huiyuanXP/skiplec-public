"""Move uploaded papers between folders, the top level and courses."""

from __future__ import annotations

import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.notes.course_store import get_course_store
from app.shared.document_ownership import is_valid_document_id
from app.shared.logger import get_logger

from . import folder_store
from .storage_service import (
    PaperPlacementConflictError,
    is_paper_reader_document,
    move_paper_reader_document,
)
from .upload_schemas import PaperReaderDocumentItem

logger = get_logger(__name__)

MOVE_TIME_BUDGET_SECONDS = 20.0
MAX_MOVES = 50


class PaperMove(ops.OperationInput):
    task_id: str
    base_version: int
    folder_id: str | None = None
    course_id: str | None = None


class PaperMoveRequest(ops.OperationInput):
    moves: list[PaperMove] = Field(..., min_length=1, max_length=MAX_MOVES)


class PaperMoveResult(BaseModel):
    task_id: str
    ok: bool
    error: Literal["not_found", "conflict", "failed"] | None = None
    folder_id: str | None = None
    course_id: str | None = None
    placement_version: int = 0


class PaperMoveResponse(BaseModel):
    results: list[PaperMoveResult]


@dataclass(frozen=True)
class MoveTarget:
    folder_id: str | None
    course_id: str | None
    keep_course: bool


class PlacementContainers:
    """The owner's live courses and paper folders, read at most once per request.

    A placement pointer outside these lists names a deleted or trashed container, so
    readers show it as None until the container returns. Folders and responses share
    this single visibility rule.
    """

    def __init__(self, clerk_user_id: str) -> None:
        self._clerk_user_id = clerk_user_id
        self._folders: dict[str, folder_store.PaperFolderRecord] | None = None
        self._courses: set[str] | None = None

    def folders(self) -> dict[str, folder_store.PaperFolderRecord]:
        if self._folders is None:
            self._folders = {
                folder.id: folder for folder in folder_store.list_folders(self._clerk_user_id)
            }
        return self._folders

    def courses(self) -> set[str]:
        if self._courses is None:
            self._courses = {
                course.id for course in get_course_store().list_courses(self._clerk_user_id)
            }
        return self._courses

    def visible(
        self, folder_id: str | None, course_id: str | None
    ) -> tuple[str | None, str | None]:
        if folder_id and folder_id not in self.folders():
            folder_id = None
        if course_id and course_id not in self.courses():
            course_id = None
        return folder_id, course_id


def hide_unknown_containers(
    clerk_user_id: str, items: Iterable[PaperReaderDocumentItem]
) -> None:
    """Clear deleted or trashed container pointers on paper items for reader responses."""
    containers = PlacementContainers(clerk_user_id)
    for item in items:
        item.folder_id, item.course_id = containers.visible(item.folder_id, item.course_id)


def _resolve_targets(
    moves: list[PaperMove], containers: PlacementContainers
) -> list[MoveTarget]:
    """Resolve every move's target up front so an unknown folder or course fails the whole request."""
    targets: list[MoveTarget] = []
    for move in moves:
        if move.folder_id is not None:
            folder = containers.folders().get(move.folder_id)
            if folder is None:
                raise ops.not_found("Folder not found")
            targets.append(
                MoveTarget(
                    folder_id=folder.id,
                    course_id=folder.course_id,
                    keep_course=False,
                )
            )
        elif "course_id" in move.model_fields_set:
            if move.course_id is None:
                targets.append(MoveTarget(folder_id=None, course_id=None, keep_course=False))
                continue
            if move.course_id not in containers.courses():
                raise ops.not_found("Course not found")
            targets.append(MoveTarget(folder_id=None, course_id=move.course_id, keep_course=False))
        else:
            targets.append(MoveTarget(folder_id=None, course_id=None, keep_course=True))
    return targets


def resolve_upload_placement(
    clerk_user_id: str, folder_id: str | None, course_id: str | None
) -> tuple[str | None, str | None]:
    """Resolve an upload target; an unknown folder or course leaves the paper at the top level.

    A live folder stores its own course even when that course is in the trash; readers hide it.
    """
    containers = PlacementContainers(clerk_user_id)
    if folder_id:
        folder = containers.folders().get(folder_id)
        if folder is not None:
            return folder.id, folder.course_id
    if course_id and course_id in containers.courses():
        return None, course_id
    return None, None


def _move_one(
    username: str,
    move: PaperMove,
    target: MoveTarget,
    containers: PlacementContainers,
) -> PaperMoveResult:
    task_id = move.task_id
    if not is_valid_document_id(task_id):
        return PaperMoveResult(task_id=task_id, ok=False, error="not_found")
    try:
        owned = is_paper_reader_document(username, task_id, strict=True)
    except Exception:
        logger.exception("Could not check paper %s before moving it", task_id)
        return PaperMoveResult(task_id=task_id, ok=False, error="failed")
    if not owned:
        return PaperMoveResult(task_id=task_id, ok=False, error="not_found")
    try:
        placement = move_paper_reader_document(
            username,
            task_id,
            base_version=move.base_version,
            folder_id=target.folder_id,
            course_id=target.course_id,
            keep_course=target.keep_course,
        )
    except FileNotFoundError:
        return PaperMoveResult(task_id=task_id, ok=False, error="not_found")
    except PaperPlacementConflictError as exc:
        folder_id, course_id = containers.visible(
            exc.placement.folder_id, exc.placement.course_id
        )
        return PaperMoveResult(
            task_id=task_id,
            ok=False,
            error="conflict",
            folder_id=folder_id,
            course_id=course_id,
            placement_version=exc.placement.placement_version,
        )
    except Exception:
        logger.exception("Failed to move paper %s", task_id)
        return PaperMoveResult(task_id=task_id, ok=False, error="failed")
    folder_id, course_id = containers.visible(placement.folder_id, placement.course_id)
    return PaperMoveResult(
        task_id=task_id,
        ok=True,
        folder_id=folder_id,
        course_id=course_id,
        placement_version=placement.placement_version,
    )


@ops.operation(
    "paper.move",
    description=(
        "Move uploaded papers into a paper folder, to the top level, or into a course. "
        "Folders decide the course; leaving a folder without a course keeps the paper's course."
    ),
    input=PaperMoveRequest,
    output=PaperMoveResponse,
    scope="papers:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def move_papers(request: PaperMoveRequest, call: ops.OperationCall) -> PaperMoveResponse:
    user = call.caller.user
    deadline = time.monotonic() + MOVE_TIME_BUDGET_SECONDS
    containers = PlacementContainers(user.clerk_user_id)
    targets = _resolve_targets(request.moves, containers)
    # Read both lists before the first write, so a failed read leaves every paper where it was.
    containers.folders()
    containers.courses()
    results: list[PaperMoveResult] = []
    for move, target in zip(request.moves, targets, strict=True):
        if time.monotonic() >= deadline:
            results.append(PaperMoveResult(task_id=move.task_id, ok=False, error="failed"))
            continue
        results.append(_move_one(user.username, move, target, containers))
    return PaperMoveResponse(results=results)
