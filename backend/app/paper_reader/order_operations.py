"""Manual order of the current account's papers."""

from pydantic import BaseModel, RootModel

from app.kernel import operations as ops
from app.notes.trash_store import get_trash_store
from app.persistence.locking import named_lock
from app.shared.document_ownership import DocumentOwnershipStorageError
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError
from app.shared.storage_utils import use_object_storage
from app.shared.user_documents import UserDocumentError, read_user_document, user_settings_file, write_user_document

from .storage_service import PaperReaderStorageError, list_paper_reader_documents

logger = get_logger(__name__)

PAPER_ORDER_FILE = "paper_order.json"


class PaperOrderDocument(RootModel[dict[str, int]]):
    """Stored paper id -> sort_order; IDs not listed keep sort_order 0."""


class ReorderPapersRequest(ops.OperationInput):
    task_ids: list[str]


def get_paper_order_path(username: str) -> str:
    return user_settings_file(username, PAPER_ORDER_FILE)


def read_paper_order(username: str) -> dict[str, int]:
    document = read_user_document(
        get_paper_order_path(username),
        PaperOrderDocument,
        label="paper order",
    )
    return {} if document is None else dict(document.root)


class ReorderPapersResponse(BaseModel):
    success: bool


def _owned_papers(username: str, task_ids: list[str]) -> set[str]:
    try:
        papers = list_paper_reader_documents(username, include_trashed=True)
        trashed = get_trash_store().trashed_ids_of_owner(username, "paper")
    except (PaperReaderStorageError, StorageReadError, DocumentOwnershipStorageError) as exc:
        logger.error("Failed to list papers for reorder: %s", exc, exc_info=True)
        raise ops.OperationError(
            "unavailable", 503, "Paper storage is temporarily unavailable", headers={"Retry-After": "1"}
        ) from exc
    existing = {item.task_id for item in papers}
    if not set(task_ids) <= existing - trashed:
        raise ops.not_found("Paper not found")
    return existing


def _resolve_order(request: ReorderPapersRequest, caller: ops.OperationCaller) -> str:
    # Proposals stop at resolution. Actual writes check membership inside the order lock.
    if caller.write_tier == "propose":
        _owned_papers(caller.user.username, request.task_ids)
    return caller.user.username


@ops.operation(
    "paper.reorder",
    description="Set the listed papers' positions in your library, keeping other papers' positions.",
    input=ReorderPapersRequest,
    output=ReorderPapersResponse,
    scope="papers:write",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve_order,
)
def reorder_papers(request: ReorderPapersRequest, call: ops.OperationCall) -> ReorderPapersResponse:
    username = call.target
    with named_lock(f"paper-order:{username}"):
        existing = _owned_papers(username, request.task_ids)
        try:
            stored = read_paper_order(username)
            order = {paper_id: position for paper_id, position in stored.items() if paper_id in existing}
            for position, task_id in enumerate(request.task_ids):
                order[task_id] = position
            write_user_document(
                get_paper_order_path(username),
                PaperOrderDocument(order),
                label="paper order",
                require_s3_sync=use_object_storage(),
            )
        except UserDocumentError as exc:
            logger.error("Paper order storage failed: %s", exc, exc_info=True)
            raise ops.OperationError(
                "unavailable", 503, "Paper order is temporarily unavailable", headers={"Retry-After": "1"}
            ) from exc
    return ReorderPapersResponse(success=True)
