"""
File saving utilities for handling uploaded files.

Provides:
- File extension extraction
- Unique filename generation
- Upload file saving with temp file + S3 upload
- Temp file cleanup utility

Moved from app.utils.file_saver to app.shared.file_saver during codebase restructuring.
"""

import os
import shutil
import tempfile
import uuid

from fastapi import UploadFile

from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_key
from app.shared.s3_service import S3Service
from app.shared.user_paths import validate_username

logger = get_logger(__name__)


def get_file_extension(filename: str) -> str:
    """Get file extension (lowercase)."""
    return os.path.splitext(filename)[1].lower()


def sanitize_filename(filename: str) -> str:
    """Collapse path separators and '..' so a client filename is one safe path segment."""
    return filename.replace("/", "_").replace("\\", "_").replace("..", "_")


def generate_unique_filename(original_filename: str) -> str:
    """Generate a unique filename to avoid collisions."""
    name, ext = os.path.splitext(original_filename)
    unique_id = str(uuid.uuid4())[:8]
    return f"{name}_{unique_id}{ext}"


def _build_s3_key_from_subdir(user: str, subdir: str, filename: str) -> str | None:
    """Build an S3 key from subdir and filename.

    Only produces a key for task-based subdirs (subdir starts with 'task/').
    Returns None for non-task subdirs (e.g., 'uploads/...').
    """
    if not user or not subdir.startswith("task/"):
        return None
    task_id = subdir[5:]  # Remove 'task/' prefix
    return build_s3_key(user, task_id, filename)


def save_file(
    file: UploadFile,
    subdir: str = "uploads",
    custom_filename: str | None = None,
    sidenote: str | None = None,
    user: str | None = None,
) -> dict:
    """
    Save an uploaded file to a temp location and upload to S3.

    Writes the file to a system temp directory (not backend/data/),
    uploads to S3 when user and task subdir are provided, and returns
    metadata including the S3 key.

    Args:
        file: FastAPI UploadFile object
        subdir: Subdirectory name (e.g., "task/26-01-19-15-30")
        custom_filename: Custom filename (optional)
        sidenote: Unused, kept for API compatibility
        user: Optional username (used for S3 key generation)

    Returns:
        dict with file info including s3_key and s3_uploaded fields
    """
    if user:
        user = validate_username(user)

    # Generate filename
    if custom_filename:
        filename = sanitize_filename(custom_filename)
    else:
        filename = generate_unique_filename(sanitize_filename(file.filename or ""))

    # Write to a temp file (not backend/data/)
    suffix = f"_{filename}"
    tmp_fd, tmp_path = tempfile.mkstemp(suffix=suffix)
    try:
        with os.fdopen(tmp_fd, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)

        file_size = os.path.getsize(tmp_path)

        # Build S3 key and upload
        s3_key = _build_s3_key_from_subdir(user, subdir, filename)
        s3_uploaded = False

        if s3_key:
            try:
                s3 = S3Service()
                s3_uploaded = s3.upload_file(tmp_path, s3_key)
                if not s3_uploaded:
                    logger.error(
                        "File storage upload returned failure",
                        extra={
                            "event_domain": "storage",
                            "event_action": "file_upload",
                            "event_outcome": "failure",
                            "fields": {"s3_key": s3_key},
                        },
                    )
            except Exception:
                logger.error(
                    "File storage upload failed",
                    exc_info=True,
                    extra={
                        "event_domain": "storage",
                        "event_action": "file_upload",
                        "event_outcome": "failure",
                        "fields": {"s3_key": s3_key},
                    },
                )

        return {
            "success": True,
            "filename": filename,
            "original_filename": file.filename,
            "file_path": tmp_path,
            "file_size": file_size,
            "file_type": get_file_extension(filename),
            "subdir": subdir,
            "s3_key": s3_key,
            "s3_uploaded": s3_uploaded,
        }
    except Exception as e:
        # Clean up temp file on failure
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise Exception(f"Failed to save file: {e}") from e


def cleanup_temp_file(file_path: str) -> None:
    """Remove a temp file if it exists in the system temp directory.

    Safe to call with any path -- only deletes files under the system
    temp directory to prevent accidental deletion of important files.
    """
    if not file_path:
        return
    if file_path.startswith(tempfile.gettempdir()):
        try:
            os.remove(file_path)
        except OSError:
            pass
