"""Read the caller's current document and its original lecture sources."""

from collections.abc import Callable
from typing import TypeVar

from app.kernel import operations as ops
from app.kernel.artifacts import workspace_for_task_folder
from app.paper_reader import storage_service as paper_storage

from .context_tool import CurrentDocumentNotFoundError, read_current_document_context
from .schemas import (
    CurrentDocumentContextRequest,
    CurrentDocumentContextResponse,
    CurrentDocumentScope,
    DocumentRequest,
    PageImageRequest,
    PageTextRequest,
    SourceResponse,
    TimeSourceRequest,
    TranscriptRequest,
    VideoFramesRequest,
)
from .source_tools import SourceRequestError, read_page_images, read_page_text, read_transcript, read_video_frames

_Response = TypeVar("_Response", CurrentDocumentContextResponse, SourceResponse)


@ops.workspace_locator("resource_scope")
def _document_workspace(scope: CurrentDocumentScope, caller: ops.OperationCaller) -> str | None:
    if scope.kind == "html_note":
        return ops.operation_workspace(scope, caller)
    username = caller.user.username
    if not paper_storage.is_paper_reader_document(username, scope.task_id, strict=True):
        return None
    try:
        folder = paper_storage.resolve_document_dir(username, scope.task_id)
    except (paper_storage.PaperReaderStorageError, ValueError):
        return None
    return workspace_for_task_folder(str(folder))


def _read(reader: Callable[..., _Response], request: DocumentRequest, call: ops.OperationCall) -> _Response:
    user = call.caller.user
    # Frames and transcripts always read the lecture task directory, even for a matching paper ID.
    if (
        call.caller.workspaces is not None
        and isinstance(request, TimeSourceRequest)
        and request.resource_scope.kind == "paper_reader"
    ):
        raise ops.OperationError("forbidden", 403, "Lecture sources require a task workspace")
    try:
        return reader(username=user.username, clerk_user_id=user.clerk_user_id, request=request)
    except CurrentDocumentNotFoundError as exc:
        raise ops.not_found("Current document not found") from exc
    except SourceRequestError as exc:
        raise ops.OperationError("invalid_input", 400, str(exc)) from exc


@ops.operation(
    "source.document_context",
    description=(
        "Read bounded text, transcript, or image-analysis context from this chat's current document. "
        "When the result is truncated, call again with offset set to next_offset to read on."
    ),
    input=CurrentDocumentContextRequest,
    output=CurrentDocumentContextResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def document_context(request: CurrentDocumentContextRequest, call: ops.OperationCall) -> CurrentDocumentContextResponse:
    return _read(read_current_document_context, request, call)


@ops.operation(
    "source.page_text",
    description=(
        "OCR / layout text of the original slide or PDF pages, each with its citation key. "
        "Start at the current page, then neighbors, then the lecture."
    ),
    input=PageTextRequest,
    output=SourceResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def page_text(request: PageTextRequest, call: ops.OperationCall) -> SourceResponse:
    return _read(read_page_text, request, call)


@ops.operation(
    "source.page_images",
    description=(
        "The original slide or PDF page as an image, for figures, diagrams, tables and layout. "
        "Defaults to the current page."
    ),
    input=PageImageRequest,
    output=SourceResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def page_images(request: PageImageRequest, call: ops.OperationCall) -> SourceResponse:
    return _read(read_page_images, request, call)


@ops.operation(
    "source.video_frames",
    description=(
        "Descriptions of lecture video frames (board, screen) with timestamps, optionally with the frame images. "
        "Defaults to the frame at the current video time."
    ),
    input=VideoFramesRequest,
    output=SourceResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def video_frames(request: VideoFramesRequest, call: ops.OperationCall) -> SourceResponse:
    return _read(read_video_frames, request, call)


@ops.operation(
    "source.transcript",
    description=(
        "Timestamped transcript of what the lecturer said. Defaults to about a minute around the current video time."
    ),
    input=TranscriptRequest,
    output=SourceResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def transcript(request: TranscriptRequest, call: ops.OperationCall) -> SourceResponse:
    return _read(read_transcript, request, call)
