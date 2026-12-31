"""
Presigned URL upload endpoints for direct browser-to-S3 uploads.

Provides a 2-step protocol:
1. POST /upload/presign   -- get a presigned PUT URL from S3
2. POST /upload/confirm   -- verify the upload succeeded (HeadObject check)

The client uploads the file directly to S3 using the presigned URL,
bypassing the backend for data transfer. This eliminates bandwidth and
memory constraints on the server for large video files.

After confirmation, the S3 key can be passed to /recording or /slides via the
`uploaded_s3_key` form field.
"""

import re
import uuid

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
)
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.document_parsing.source_files import available_source_name, check_upload_type
from app.kernel.artifacts import pin_source_references, workspace_for_task_folder
from app.notes import trash
from app.shared.document_ownership import paper_document_ids
from app.shared.file_saver import sanitize_filename
from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_key, build_s3_prefix
from app.shared.s3_service import S3Service
from app.shared.s3_service.upload_sessions import upload_sessions
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)
router = APIRouter(prefix="/upload")

# Presigned URL validity: 1 hour (sufficient for large uploads)
PRESIGN_EXPIRATION_SECONDS = 3600

# Maximum file size for presigned upload: 5 GB
MAX_PRESIGNED_FILE_SIZE = 5 * 1024 * 1024 * 1024

_TASK_FOLDER_PATTERN = re.compile(r"^[a-zA-Z0-9_\-]+$")

# S3 key format: users/{username}/tasks/{task_folder}/{filename}
_S3_KEY_PATTERN = re.compile(r"^users/[a-zA-Z0-9_\-]+/tasks/[a-zA-Z0-9_\-]+/.+$")
_MATERIAL_ID_PATTERN = re.compile(r"^[0-9a-f]{24}$")
_STAGING_TOKEN_PATTERN = re.compile(r"^[0-9a-f]{32}$")

MATERIAL_STAGING_ROOT = ".staging/materials"
ADDED_MATERIAL = "added"

# Content types accepted for recording and document uploads
ALLOWED_CONTENT_TYPES = frozenset(
    {
        "video/mp4",
        "video/webm",
        "video/quicktime",
        "video/x-matroska",
        "video/x-msvideo",
        "video/x-ms-wmv",
        "video/x-flv",
        "video/mpeg",
        "video/mp2t",
        "audio/mpeg",
        "audio/wav",
        "audio/ogg",
        "audio/webm",
        "audio/mp4",
        "audio/x-m4a",
        "audio/flac",
        "audio/aac",
        "application/pdf",
        "application/octet-stream",
    }
)


def validate_task_folder(task_folder: str) -> str:
    """Validate task_folder to prevent path traversal."""
    if ".." in task_folder or "/" in task_folder or "\\" in task_folder:
        raise HTTPException(status_code=400, detail="Invalid task_folder: path traversal detected")
    if not _TASK_FOLDER_PATTERN.match(task_folder):
        raise HTTPException(status_code=400, detail="Invalid task_folder format")
    return task_folder


def validate_s3_key(s3_key: str, username: str) -> None:
    """Validate that s3_key belongs to the user and has no path traversal."""
    if ".." in s3_key:
        raise HTTPException(status_code=400, detail="Invalid S3 key: path traversal detected")
    if not s3_key.startswith(f"users/{username}/"):
        raise HTTPException(status_code=403, detail="S3 key does not belong to current user")
    if not _S3_KEY_PATTERN.match(s3_key):
        raise HTTPException(status_code=400, detail="Invalid S3 key format")


def material_staging_prefix(username: str, task_folder: str) -> str:
    """Return the dedicated prefix for a note's material replacement uploads."""
    return f"{build_s3_prefix(username, task_folder)}/{MATERIAL_STAGING_ROOT}/"


def build_material_staging_key(
    username: str,
    task_folder: str,
    material_id: str,
    filename: str,
) -> str:
    """Build a server-owned staging key for a material replacement or addition upload."""
    return f"{material_staging_prefix(username, task_folder)}{material_id}/{uuid.uuid4().hex}/{filename}"


def _staging_parts(username: str, task_folder: str, s3_key: str) -> tuple[str, str] | None:
    prefix = material_staging_prefix(username, task_folder)
    if not s3_key.startswith(prefix):
        return None
    parts = s3_key[len(prefix):].split("/")
    if len(parts) != 3:
        return None
    material_id, token, filename = parts
    if material_id != ADDED_MATERIAL and not _MATERIAL_ID_PATTERN.fullmatch(material_id):
        return None
    if not _STAGING_TOKEN_PATTERN.fullmatch(token):
        return None
    if (
        not filename
        or filename.startswith(".")
        or "\\" in filename
        or ".." in filename
        or "/" in filename
        or len(filename) > 255
    ):
        return None
    return material_id, filename


def material_staging_filename(
    username: str,
    task_folder: str,
    s3_key: str,
    *,
    allow_added: bool = True,
) -> str | None:
    """Return the staged filename when s3_key is under the note's material staging prefix."""
    parts = _staging_parts(username, task_folder, s3_key)
    if parts is None:
        return None
    material_id, filename = parts
    if material_id == ADDED_MATERIAL and not allow_added:
        return None
    return filename


def added_material_staging_filename(username: str, task_folder: str, s3_key: str) -> str | None:
    """Return the staged filename when s3_key is an added-recording staging upload."""
    parts = _staging_parts(username, task_folder, s3_key)
    if parts is None or parts[0] != ADDED_MATERIAL:
        return None
    return parts[1]


def _validate_material_id(material_id: str) -> str:
    if not _MATERIAL_ID_PATTERN.fullmatch(material_id):
        raise HTTPException(status_code=400, detail="Invalid material_id")
    return material_id


def _validate_material_staging_filename(filename: str) -> str:
    safe_filename = sanitize_filename(filename)
    if (
        not safe_filename
        or safe_filename.startswith(".")
        or "/" in safe_filename
        or "\\" in safe_filename
        or ".." in safe_filename
        or len(safe_filename) > 255
    ):
        raise HTTPException(status_code=400, detail="Invalid filename")
    return safe_filename


# ---------------------------------------------------------------------------
# Request / Response models
# ---------------------------------------------------------------------------

class PresignRequest(BaseModel):
    """Request body for generating a presigned upload URL."""

    filename: str = Field(..., min_length=1, max_length=255)
    task_folder: str = Field(..., min_length=1, max_length=100)
    file_size: int = Field(..., gt=0)
    content_type: str = Field(default="application/octet-stream")


class MaterialReplacementPresignRequest(BaseModel):
    """Request body for generating a material replacement staging upload URL."""

    filename: str = Field(..., min_length=1, max_length=255)
    task_folder: str = Field(..., min_length=1, max_length=100)
    material_id: str = Field(..., min_length=1, max_length=128)
    file_size: int = Field(..., gt=0)
    content_type: str = Field(default="application/octet-stream")


class PresignResponse(BaseModel):
    """Response containing the presigned URL and upload metadata."""

    presigned_url: str
    s3_key: str
    task_folder: str
    filename: str
    content_type: str
    expires_in: int


class ConfirmRequest(BaseModel):
    """Request body for confirming a presigned upload."""

    s3_key: str = Field(..., min_length=1)


class ConfirmResponse(BaseModel):
    """Response after verifying a presigned upload."""

    s3_key: str
    verified: bool
    actual_size: int
    message: str


class DeleteKeyRequest(BaseModel):
    """Request body for deleting a single presigned upload object."""

    s3_key: str = Field(..., min_length=1)


class DeleteKeyResponse(BaseModel):
    """Response after deleting a presigned upload object."""

    s3_key: str
    status: str


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


def _issue_presigned_upload(
    username: str,
    task_folder: str,
    s3_key: str,
    filename: str,
    file_size: int,
    content_type: str,
) -> PresignResponse:
    if file_size > MAX_PRESIGNED_FILE_SIZE:
        raise HTTPException(
            status_code=400,
            detail=f"File size exceeds maximum allowed ({MAX_PRESIGNED_FILE_SIZE // (1024 * 1024 * 1024)} GB)",
        )

    if s3_key == build_s3_key(username, task_folder, filename):
        folder = resolve_user_task_folder(username, task_folder)
        pin_source_references(workspace_for_task_folder(folder), filename)

    safe_content_type = content_type if content_type in ALLOWED_CONTENT_TYPES else "application/octet-stream"
    s3 = S3Service()
    presigned_url = s3.generate_presigned_upload_url(
        s3_key,
        content_type=safe_content_type,
        expiration_seconds=PRESIGN_EXPIRATION_SECONDS,
    )

    if not presigned_url:
        raise HTTPException(status_code=500, detail="Failed to generate presigned upload URL")

    # Store declared size server-side for integrity verification in /confirm.
    # TTL includes extra buffer beyond the presigned URL expiry for slow uploads.
    upload_sessions.create(
        s3_key=s3_key,
        owner=username,
        namespace=build_s3_prefix(username, task_folder),
        file_size=file_size,
        ttl_seconds=PRESIGN_EXPIRATION_SECONDS + 600,
    )

    logger.info(
        "[PRESIGNED] Generated URL: user=%s file=%s size=%s key=%s",
        username,
        filename,
        file_size,
        s3_key,
    )

    return PresignResponse(
        presigned_url=presigned_url,
        s3_key=s3_key,
        task_folder=task_folder,
        filename=filename,
        content_type=safe_content_type,
        expires_in=PRESIGN_EXPIRATION_SECONDS,
    )


@router.post("/presign", response_model=PresignResponse)
def generate_presigned_url(
    body: PresignRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Generate a presigned PUT URL for direct browser-to-S3 upload.

    The client uses the returned URL to PUT the file directly to S3.
    The Content-Type header in the PUT request must match the content_type
    returned here (S3 enforces this via the presigned URL signature).

    The declared file_size is stored server-side and verified in /confirm.
    """
    username = current_user.username
    validate_task_folder(body.task_folder)
    trash.ensure_live_note(current_user.clerk_user_id, body.task_folder)
    if body.task_folder in paper_document_ids(username):
        raise HTTPException(status_code=404, detail="Note not found")
    safe_filename = available_source_name(body.filename, ())
    check_upload_type(safe_filename)
    return _issue_presigned_upload(
        username,
        body.task_folder,
        build_s3_key(username, body.task_folder, safe_filename),
        safe_filename,
        body.file_size,
        body.content_type,
    )


@router.post("/presign/material-addition", response_model=PresignResponse)
def generate_material_addition_presigned_url(
    body: PresignRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Generate a presigned PUT URL for a recording added to an existing note.

    The upload lands under the note's dedicated staging prefix, so the original
    recording and stored materials are never overwritten before confirmation.
    """
    username = current_user.username
    validate_task_folder(body.task_folder)
    trash.ensure_live_note(current_user.clerk_user_id, body.task_folder)
    if body.task_folder in paper_document_ids(username):
        raise HTTPException(status_code=404, detail="Note not found")
    safe_filename = _validate_material_staging_filename(body.filename)
    check_upload_type(safe_filename)
    return _issue_presigned_upload(
        username,
        body.task_folder,
        build_material_staging_key(username, body.task_folder, ADDED_MATERIAL, safe_filename),
        safe_filename,
        body.file_size,
        body.content_type,
    )


@router.post("/presign/material-replacement", response_model=PresignResponse)
def generate_material_replacement_presigned_url(
    body: MaterialReplacementPresignRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Generate a presigned PUT URL under the note's dedicated material staging prefix.

    The destination is derived from the authenticated user, task folder and material id,
    so callers cannot select a path that holds a note or stored material.
    """
    username = current_user.username
    validate_task_folder(body.task_folder)
    trash.ensure_live_note(current_user.clerk_user_id, body.task_folder)
    if body.task_folder in paper_document_ids(username):
        raise HTTPException(status_code=404, detail="Note not found")
    material_id = _validate_material_id(body.material_id)
    safe_filename = _validate_material_staging_filename(body.filename)
    check_upload_type(safe_filename)
    return _issue_presigned_upload(
        username,
        body.task_folder,
        build_material_staging_key(username, body.task_folder, material_id, safe_filename),
        safe_filename,
        body.file_size,
        body.content_type,
    )


def _delete_upload(s3: S3Service, username: str, s3_key: str) -> None:
    # A cleanup request can arrive after this key was registered as a source.
    task_folder, relative = s3_key.split("/", 4)[3:]
    folder = resolve_user_task_folder(username, task_folder)
    pin_source_references(workspace_for_task_folder(folder), relative)
    s3.delete_file(s3_key)


@router.post("/confirm", response_model=ConfirmResponse)
def confirm_presigned_upload(
    body: ConfirmRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Verify that a presigned upload completed successfully.

    Checks:
    - The s3_key was issued by a prior /presign call (session tracking)
    - The object exists in S3 (HeadObject)
    - The actual size matches the server-stored declared size (integrity)

    This must be called after the browser PUT completes, before triggering
    any processing pipeline.
    """
    username = current_user.username
    validate_s3_key(body.s3_key, username)

    # Verify this key was issued by a prior /presign call
    task_folder = body.s3_key.split("/", 4)[3]
    declared_size = upload_sessions.consume(
        s3_key=body.s3_key,
        owner=username,
        namespace=build_s3_prefix(username, task_folder),
    )
    if declared_size is None:
        raise HTTPException(
            status_code=400,
            detail="No presign session found for this key. Request a new presigned URL first.",
        )

    s3 = S3Service()
    metadata = s3.get_object_metadata(body.s3_key)

    if metadata is None:
        raise HTTPException(
            status_code=404,
            detail="Upload not found in storage. The file may not have been uploaded or the presigned URL may have expired.",
        )

    actual_size = metadata["size"]

    # Size mismatch indicates incomplete or corrupted upload
    if actual_size != declared_size:
        # Clean up the incomplete object
        _delete_upload(s3, username, body.s3_key)
        logger.warning(
            "[PRESIGNED] Size mismatch, deleted object: user=%s key=%s expected=%s actual=%s",
            username,
            body.s3_key,
            declared_size,
            actual_size,
        )
        raise HTTPException(
            status_code=409,
            detail=f"Upload integrity check failed: expected {declared_size} bytes, got {actual_size} bytes. The incomplete file has been removed.",
        )

    logger.info(
        "[PRESIGNED] Upload confirmed: user=%s key=%s size=%s",
        username,
        body.s3_key,
        actual_size,
    )

    return ConfirmResponse(
        s3_key=body.s3_key,
        verified=True,
        actual_size=actual_size,
        message="Upload verified successfully",
    )


@router.post("/delete-key", response_model=DeleteKeyResponse)
def delete_presigned_key(
    body: DeleteKeyRequest,
    current_user: CurrentUser = Depends(get_current_user),
):
    """Delete a single S3 object that was uploaded via presigned URL.

    Used to clean up skipped or failed uploads so no partial files linger in S3.
    The caller must own the key (enforced via username prefix check).
    """
    username = current_user.username
    validate_s3_key(body.s3_key, username)

    _delete_upload(S3Service(), username, body.s3_key)

    logger.info(
        "[PRESIGNED] Deleted upload key: user=%s key=%s",
        username,
        body.s3_key,
    )

    return DeleteKeyResponse(s3_key=body.s3_key, status="deleted")
