"""Reading progress on the caller's notes and papers."""

from __future__ import annotations

from pydantic import Field

from app.kernel import operations as ops
from app.kernel.artifacts import workspace_for_task_folder
from app.learning import progress_routes
from app.learning.progress_routes import NoteProgressResponse, PaperProgressResponse, PaperReadingReport, _note, _paper
from app.learning.progress_service import NoteNotFoundError, NoteView, ProgressService
from app.learning.progress_store import ProgressStoreError
from app.paper_reader.document_routes import require_paper
from app.paper_reader.storage_service import PaperReaderStorageError, resolve_document_dir
from app.shared.logger import get_logger

logger = get_logger(__name__)


class GetProgress(ops.OperationInput):
    task_id: str = Field(..., min_length=1)


def _owned_note(request: GetProgress, caller: ops.OperationCaller) -> NoteView:
    try:
        return progress_routes.get_progress_service(caller.user).note(request.task_id)
    except NoteNotFoundError:
        raise ops.not_found("Note not found") from None


@ops.operation(
    "progress.get",
    description=(
        "Get reading progress and completion by chapter, knowledge point mastery, "
        "and the review queue for one of your notes by task ID."
    ),
    input=GetProgress,
    output=NoteProgressResponse,
    scope="progress:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_owned_note,
)
def get_progress(request: GetProgress, call: ops.OperationCall) -> NoteProgressResponse:
    return _note(call.target)


class GetPaperProgress(ops.OperationInput):
    paper_id: str


class ReportPaperReading(GetPaperProgress, PaperReadingReport):
    pass


@ops.workspace_locator("paper_id")
def _paper_workspace(paper_id: str, caller: ops.OperationCaller) -> str | None:
    try:
        return workspace_for_task_folder(str(resolve_document_dir(caller.user.username, paper_id)))
    except (PaperReaderStorageError, ValueError):
        return None


def _owned_paper(request: GetPaperProgress, caller: ops.OperationCaller) -> ProgressService:
    require_paper(caller.user.username, request.paper_id)
    return progress_routes.get_progress_service(caller.user)


def _progress_unavailable(exc: ProgressStoreError) -> ops.OperationError:
    logger.error("Reading progress storage failed: %s", exc, exc_info=True)
    return ops.OperationError("unavailable", 503, "Progress storage is temporarily unavailable")


@ops.operation(
    "progress.get_paper",
    description="Read whether you opened a paper and the furthest fraction you read.",
    input=GetPaperProgress,
    output=PaperProgressResponse,
    scope="progress:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_owned_paper,
)
def get_paper_progress(request: GetPaperProgress, call: ops.OperationCall) -> PaperProgressResponse:
    try:
        return _paper(call.target.paper_progress(request.paper_id))
    except ProgressStoreError as exc:
        raise _progress_unavailable(exc) from exc


@ops.operation(
    "progress.report_paper_reading",
    description="Mark a paper opened and keep the larger of its stored and reported reading fractions.",
    input=ReportPaperReading,
    output=PaperProgressResponse,
    scope="progress:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_owned_paper,
)
def report_paper_reading(request: ReportPaperReading, call: ops.OperationCall) -> PaperProgressResponse:
    try:
        return _paper(call.target.save_paper_reading(request.paper_id, request.furthest_fraction))
    except ProgressStoreError as exc:
        raise _progress_unavailable(exc) from exc
