"""Paper parse and translation Operations over uploaded papers."""

from typing import Any

from fastapi import HTTPException
from pydantic import Field, model_validator

from app.auth.dependencies import CurrentUser
from app.document_parsing.helpers import check_negative_balance
from app.kernel import operations as ops
from app.kernel.recipe_runner import RunOptions
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    resolve_endpoint_for_dispatch,
    resolve_endpoint_for_user,
)
from app.llm.model_source import agent_provider_id
from app.llm.translation_errors import RejectedReplyError, TranslationError
from app.shared.document_ownership import is_valid_document_id
from app.shared.logger import get_logger

from .mineru_client import MinerUNotConfiguredError
from .parse_tasks import (
    PaperParseConflictError,
    PaperParseDispatchError,
    PaperParseNotRetryableError,
    start_paper_parse_retry,
)
from .storage_service import (
    PaperReaderLocalPersistenceError,
    PaperReaderRemotePersistenceError,
    PaperReaderStorageError,
    is_paper_reader_document,
    read_translation_layout,
)
from .translation_inputs import translation_sources
from .translation_recipe import generate_and_store_translations, retranslate_stored_block
from .translation_schemas import (
    MAX_BLOCK_TEXT,
    BlockId,
    PaperReaderTranslationBlockRequest,
    PaperReaderTranslationGenerateRequest,
    PaperReaderTranslationResponse,
    PaperReaderTranslationRetranslateRequest,
)
from .translation_service import (
    TranslationNotFoundError,
    require_stored_block,
    visible_translations,
)

logger = get_logger(__name__)


class PaperParseLayout(ops.OperationInput):
    task_id: str


class PaperTranslateBlocks(ops.OperationInput):
    task_id: str
    file_name: str = Field(..., min_length=1, max_length=500)
    model: str = Field(..., min_length=1, max_length=200)
    provider: str = Field("", max_length=64)
    target_language: str = Field("zh-CN", max_length=40)
    block_ids: list[BlockId] = Field(..., min_length=1, max_length=5000)
    retranslate: bool = False

    @model_validator(mode="after")
    def _single_block_when_retranslating(self) -> "PaperTranslateBlocks":
        if self.retranslate and len(self.block_ids) != 1:
            raise ValueError("retranslate requires exactly one block")
        return self


def validate_markdown_file_name(file_name: str) -> str:
    if not file_name.lower().endswith(".md") or "/" in file_name or "\\" in file_name or ".." in file_name:
        raise HTTPException(status_code=400, detail="Invalid file name")
    return file_name


def _require_valid_task_id(task_id: str) -> None:
    if not is_valid_document_id(task_id):
        raise ops.OperationError("invalid_input", 400, "Invalid task ID")


def _owned_paper_id(username: str, task_id: str) -> str:
    _require_valid_task_id(task_id)
    if not is_paper_reader_document(username, task_id, strict=True):
        raise ops.not_found("Paper not found")
    return task_id


def _resolve_parse_paper(request: PaperParseLayout, caller: ops.OperationCaller) -> str:
    """Accept the paper document id or one of its parse task ids for the same owner."""
    identifier = request.task_id
    _require_valid_task_id(identifier)
    try:
        if is_paper_reader_document(caller.user.username, identifier):
            return identifier
    except (PaperReaderStorageError, ValueError):
        pass
    from app.document_parsing.task_service import TaskType, task_manager

    task = task_manager.get_task(identifier)
    if (
        task is None
        or task.type is not TaskType.PAPER_PARSE
        or task.clerk_user_id != caller.user.clerk_user_id
    ):
        raise ops.not_found("Paper not found")
    workflow = (task.result or {}).get("workflow") or {}
    document_id = str(workflow.get("document_id") or task.short_id or "")
    if not document_id or not is_paper_reader_document(caller.user.username, document_id):
        raise ops.not_found("Paper not found")
    return document_id


def _resolve_translate_paper(request: PaperTranslateBlocks, caller: ops.OperationCaller) -> str:
    return _owned_paper_id(caller.user.username, request.task_id)


@ops.operation(
    "paper.parse_layout",
    description=(
        "Queue a MinerU layout parse for an uploaded paper after a failed or cancelled parse. "
        "Poll job.get with the returned job_id."
    ),
    input=PaperParseLayout,
    output=ops.JobHandle,
    scope="papers:write",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="job",
    resolve=_resolve_parse_paper,
)
def parse_layout(request: PaperParseLayout, call: ops.OperationCall) -> ops.JobHandle:
    try:
        task = start_paper_parse_retry(current_user=call.caller.user, document_id=call.target)
    except FileNotFoundError as exc:
        raise ops.not_found("Paper not found") from exc
    except MinerUNotConfiguredError as exc:
        raise ops.OperationError("unavailable", 503, "MinerU 未配置") from exc
    except (PaperParseConflictError, PaperParseNotRetryableError) as exc:
        raise ops.conflict(str(exc)) from exc
    except PaperParseDispatchError as exc:
        raise ops.OperationError("unavailable", 503, str(exc)) from exc
    except PaperReaderRemotePersistenceError as exc:
        raise ops.OperationError(
            "unavailable", 503, "Paper could not be persisted to object storage"
        ) from exc
    except PaperReaderLocalPersistenceError as exc:
        raise ops.OperationError("failed", 500, "Paper could not be persisted") from exc
    except PaperReaderStorageError as exc:
        raise ops.OperationError("invalid_input", 422, str(exc)) from exc
    return ops.JobHandle(job_id=task.id, status="pending")


def require_retranslation_target(user: CurrentUser, task_id: str, file_name: str, block_id: str) -> None:
    try:
        require_stored_block(user.clerk_user_id, user.username, task_id, file_name, block_id)
    except TranslationNotFoundError as exc:
        raise ops.not_found(str(exc)) from exc


def _translation_inputs(
    request: PaperTranslateBlocks, user: CurrentUser,
) -> tuple[list[PaperReaderTranslationBlockRequest], dict[str, Any]]:
    try:
        layout, lineage = read_translation_layout(user.username, request.task_id)
        sources = translation_sources(layout, request.block_ids)
    except Exception as exc:
        # Deletion can win the parse lock after the initial ownership check.
        _owned_paper_id(user.username, request.task_id)
        logger.exception("Failed to read paper layout for task %s", request.task_id)
        raise ops.OperationError("unavailable", 503, "Could not read the paper layout; try again later") from exc
    if any(not sources.get(key) for key in request.block_ids):
        raise ops.conflict("The paper layout has changed. Refresh the paper and try again.")
    if any(len(text) > MAX_BLOCK_TEXT for text in sources.values()):
        raise ops.OperationError("invalid_input", 422, "Translation block exceeds the text limit")
    return [PaperReaderTranslationBlockRequest(id=key, text=sources[key]) for key in request.block_ids], lineage


def _translation_failure(exc: TranslationError) -> ops.OperationError:
    detail: Any = (
        {"code": "upstream_rejected", "kind": exc.rejection, "message": str(exc)}
        if exc.rejection
        else str(exc)
    )
    return ops.OperationError("failed", 502, detail, details={"paid": True} if exc.paid else None)


@ops.operation(
    "paper.translate_blocks",
    description=(
        "Translate MinerU blocks of an uploaded paper and store them with cached results; "
        "retranslate replaces one stored block."
    ),
    input=PaperTranslateBlocks,
    output=PaperReaderTranslationResponse,
    scope="papers:write",
    side_effect="write",
    idempotent=False,
    undo="head",
    mode="sync",
    resolve=_resolve_translate_paper,
)
def translate_blocks(request: PaperTranslateBlocks, call: ops.OperationCall) -> PaperReaderTranslationResponse:
    user = call.caller.user
    task_id = call.target
    file_name = validate_markdown_file_name(request.file_name)
    check_negative_balance(user.clerk_user_id)
    # Every uncached block in this batch uses the same Endpoint.
    requested_provider = request.provider.strip()
    if agent_provider_id(requested_provider) is not None:
        provider = resolve_endpoint_for_dispatch(
            user.clerk_user_id, requested_provider, request.model
        )
    elif requested_provider:
        provider = resolve_endpoint_for_user(user.clerk_user_id, requested_provider)
    else:
        provider = resolve_endpoint_for_dispatch(user.clerk_user_id, "", None)

    options = RunOptions(
        model=request.model, endpoint=provider, effort=None, clerk_user_id=user.clerk_user_id,
        task_id=task_id, concurrency=1,
    )
    try:
        blocks, lineage = _translation_inputs(request, user)
    except ops.OperationError:
        # The runner must observe overlapping attempts before waiting for the document lock.
        if request.retranslate:
            require_retranslation_target(user, task_id, file_name, request.block_ids[0])
        raise

    if request.retranslate:
        retranslate_request = PaperReaderTranslationRetranslateRequest(
            file_name=file_name,
            model=request.model,
            provider=request.provider,
            target_language=request.target_language,
            block=blocks[0],
        )
        try:
            store = retranslate_stored_block(
                options=options,
                username=user.username,
                task_id=task_id,
                request=retranslate_request,
                input_lineage=lineage,
            )
        except BuiltinEndpointNotConfiguredError:
            raise
        except TranslationNotFoundError as exc:
            raise ops.not_found(str(exc)) from exc
        except RejectedReplyError as exc:
            raise ops.OperationError(
                "failed", 502, {"code": "translation_rejected", "message": str(exc)}
            ) from exc
        except TranslationError as exc:
            raise _translation_failure(exc) from exc
        return PaperReaderTranslationResponse(
            task_id=task_id,
            file_name=file_name,
            target_language=request.target_language,
            translations=visible_translations(store, file_name, request.target_language),
        )

    generate_request = PaperReaderTranslationGenerateRequest(
        file_name=file_name,
        model=request.model,
        provider=request.provider,
        target_language=request.target_language,
        blocks=blocks,
    )
    try:
        store, failures = generate_and_store_translations(
            options=options,
            username=user.username,
            task_id=task_id,
            request=generate_request,
            input_lineage=lineage,
        )
    except BuiltinEndpointNotConfiguredError:
        raise
    except TranslationNotFoundError as exc:
        raise ops.not_found(str(exc)) from exc
    except TranslationError as exc:
        raise _translation_failure(exc) from exc
    return PaperReaderTranslationResponse(
        task_id=task_id,
        file_name=file_name,
        target_language=request.target_language,
        translations=visible_translations(
            store,
            file_name,
            request.target_language,
            requested=set(request.block_ids),
            failed=failures,
        ),
        failures=failures,
    )
