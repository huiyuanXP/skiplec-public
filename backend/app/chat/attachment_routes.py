"""Chat attachment upload and retrieval routes."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

from app.auth.dependencies import CurrentUser, get_current_user
from app.chat.attachments import (
    MAX_ATTACHMENT_BYTES,
    AttachmentNotFoundError,
    AttachmentStorageError,
    AttachmentTooLargeError,
    AttachmentValidationError,
    delete_attachment,
    image_data_url_from_bytes,
    read_attachment_context,
    read_attachment_with_bytes,
    save_attachment,
)
from app.chat.schemas import ChatAttachment
from app.shared.content_disposition import content_disposition
from app.shared.logger import get_logger

logger = get_logger(__name__)
router = APIRouter()


class AttachmentContextResponse(BaseModel):
    """Prepared attachment context for the pi Agent path."""

    attachment: ChatAttachment
    text: str | None = None
    image_data_url: str | None = None
    text_truncated: bool = False


@router.post("/attachments", response_model=ChatAttachment)
def upload_attachment(
    file: UploadFile = File(...),
    current_user: CurrentUser = Depends(get_current_user),
):
    """Validate and store an image, text or PDF attachment for chat messages."""
    data = file.file.read(MAX_ATTACHMENT_BYTES + 1)
    try:
        if len(data) > MAX_ATTACHMENT_BYTES:
            raise AttachmentTooLargeError()
        attachment = save_attachment(current_user.username, file.filename or "attachment", data)
    except AttachmentValidationError as exc:
        logger.warning(
            "Chat attachment upload rejected",
            extra={
                "event_domain": "chat",
                "event_action": "attachment_upload",
                "event_outcome": "failure",
                "fields": {"clerk_user_id": current_user.clerk_user_id, "size": len(data)},
            },
        )
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from None
    except AttachmentStorageError:
        logger.error(
            "Chat attachment upload failed",
            exc_info=True,
            extra={
                "event_domain": "chat",
                "event_action": "attachment_upload",
                "event_outcome": "failure",
                "fields": {"clerk_user_id": current_user.clerk_user_id, "size": len(data)},
            },
        )
        raise HTTPException(status_code=500, detail="Failed to store attachment") from None
    logger.info(
        "Chat attachment uploaded",
        extra={
            "event_domain": "chat",
            "event_action": "attachment_upload",
            "event_outcome": "success",
            "fields": {
                "clerk_user_id": current_user.clerk_user_id,
                "attachment_id": attachment.id,
                "kind": attachment.kind,
                "size": attachment.size,
            },
        },
    )
    return attachment


@router.get("/attachments/{attachment_id}")
def get_attachment(
    attachment_id: str,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Return the caller's attachment bytes with safe disposition headers."""
    try:
        attachment, data = read_attachment_with_bytes(current_user.username, attachment_id)
    except AttachmentNotFoundError:
        raise HTTPException(status_code=404, detail="Attachment not found") from None
    disposition: Literal["attachment", "inline"] = (
        "attachment"
        if attachment.mime_type == "application/pdf"
        or attachment.mime_type == "application/json"
        or attachment.mime_type.startswith("text/")
        else "inline"
    )
    return Response(
        content=data,
        media_type=attachment.mime_type,
        headers={
            "Content-Disposition": content_disposition(
                attachment.name, fallback="attachment", disposition=disposition
            ),
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/attachments/{attachment_id}/context", response_model=AttachmentContextResponse)
def get_attachment_context(
    attachment_id: str,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Return one owned attachment's extracted text or a single-read image data URL."""
    try:
        loaded = read_attachment_context(current_user.username, attachment_id)
    except AttachmentNotFoundError:
        raise HTTPException(status_code=404, detail="Attachment not found") from None
    image_data_url = None
    if loaded.kind == "image" and loaded.data is not None:
        image_data_url = image_data_url_from_bytes(loaded.mime_type, loaded.data)
    return AttachmentContextResponse(
        attachment=loaded.attachment,
        text=loaded.text if loaded.kind in {"text", "pdf"} else None,
        image_data_url=image_data_url,
        text_truncated=loaded.text_truncated,
    )


@router.delete("/attachments/{attachment_id}", status_code=204)
def delete_attachment_route(
    attachment_id: str,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Delete one owned attachment that no chat message of the caller references."""
    from app.chat.service import conversation_service

    try:
        referenced = conversation_service.referenced_attachment_ids(
            current_user.clerk_user_id, [attachment_id]
        )
    except Exception:
        logger.error(
            "Chat attachment delete reference check failed",
            exc_info=True,
            extra={
                "event_domain": "chat",
                "event_action": "attachment_delete",
                "event_outcome": "failure",
                "fields": {
                    "clerk_user_id": current_user.clerk_user_id,
                    "attachment_id": attachment_id,
                },
            },
        )
        raise HTTPException(status_code=503, detail="Failed to check attachment references") from None
    if attachment_id in referenced:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "ATTACHMENT_IN_USE",
                "message": "This attachment is used in a chat message and cannot be deleted.",
            },
        )
    try:
        delete_attachment(current_user.username, attachment_id)
    except AttachmentNotFoundError:
        raise HTTPException(status_code=404, detail="Attachment not found") from None
    except AttachmentStorageError:
        logger.error(
            "Chat attachment delete failed",
            exc_info=True,
            extra={
                "event_domain": "chat",
                "event_action": "attachment_delete",
                "event_outcome": "failure",
                "fields": {
                    "clerk_user_id": current_user.clerk_user_id,
                    "attachment_id": attachment_id,
                },
            },
        )
        raise HTTPException(status_code=500, detail="Failed to delete attachment") from None
    return Response(status_code=204)
