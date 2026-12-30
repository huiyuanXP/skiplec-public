from fastapi import APIRouter, Depends, HTTPException

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.operations import OperationCaller, execute_operation

from .document_routes import require_paper
from .paper_operations import require_retranslation_target, validate_markdown_file_name
from .translation_schemas import (
    PaperReaderTranslationDeleted,
    PaperReaderTranslationGenerateRequest,
    PaperReaderTranslationResponse,
    PaperReaderTranslationRetranslateRequest,
)
from .translation_service import (
    load_visible_translations,
    translation_language,
    trash_translations,
    visible_translations,
)

router = APIRouter()


@router.get("/task/{task_id}/translations", response_model=PaperReaderTranslationResponse)
def get_paper_translations(
    task_id: str,
    file_name: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationResponse:
    """Return persisted paper-reader block translations for a Markdown file."""
    require_paper(current_user.username, task_id)
    file_name = validate_markdown_file_name(file_name)
    store = load_visible_translations(current_user.clerk_user_id, current_user.username, task_id, file_name)
    return PaperReaderTranslationResponse(
        task_id=task_id,
        file_name=file_name,
        target_language=translation_language(store),
        translations=visible_translations(store, file_name),
    )


@router.post("/task/{task_id}/translations/generate", response_model=PaperReaderTranslationResponse)
def generate_paper_translations(
    task_id: str,
    request: PaperReaderTranslationGenerateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationResponse:
    """Translate MinerU JSON blocks and persist them beside the paper-reader task files."""
    return execute_operation(
        "paper.translate_blocks",
        {
            "task_id": task_id,
            "file_name": request.file_name,
            "model": request.model,
            "provider": request.provider,
            "target_language": request.target_language,
            "block_ids": [block.id for block in request.blocks],
            "retranslate": False,
        },
        OperationCaller.session(current_user),
    )


@router.post("/task/{task_id}/translations/retranslate", response_model=PaperReaderTranslationResponse)
def retranslate_paper_block(
    task_id: str,
    request: PaperReaderTranslationRetranslateRequest,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationResponse:
    """Translate one stored block again, replacing only that block; a model failure keeps the old text."""
    if not request.block.text.strip():
        require_paper(current_user.username, task_id)
        require_retranslation_target(current_user, task_id, validate_markdown_file_name(request.file_name), request.block.id)
        raise HTTPException(
            status_code=502, detail={"code": "translation_rejected", "message": "Translation block has no text"}
        )
    return execute_operation(
        "paper.translate_blocks",
        {
            "task_id": task_id,
            "file_name": request.file_name,
            "model": request.model,
            "provider": request.provider,
            "target_language": request.target_language,
            "block_ids": [request.block.id],
            "retranslate": True,
        },
        OperationCaller.session(current_user),
    )


@router.delete("/task/{task_id}/translations", response_model=PaperReaderTranslationDeleted)
def delete_paper_translations(
    task_id: str,
    file_name: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> PaperReaderTranslationDeleted:
    """Move the paper's translation store to the trash, restorable with the trash for seven days."""
    require_paper(current_user.username, task_id)
    file_name = validate_markdown_file_name(file_name)
    item_id = trash_translations(current_user.clerk_user_id, current_user.username, task_id, file_name)
    if item_id is None:
        raise HTTPException(status_code=404, detail="Translation not found")
    return PaperReaderTranslationDeleted(success=True, trash_id=item_id)
