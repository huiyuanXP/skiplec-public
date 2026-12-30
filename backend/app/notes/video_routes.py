"""Video files of a note task: manifest and Range-capable playback.

The task folder keeps the original recording uploaded for the note. These routes
expose that recording only through the authenticated, ownership-scoped task path
and through `NoteRoute`, which answers 404 for trashed notes and uploaded papers.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse, StreamingResponse

from app.auth.dependencies import get_current_username
from app.document_parsing.helpers import VIDEO_EXTENSIONS
from app.notes import trash
from app.shared import path_helper
from app.shared.byte_range import parse_byte_range
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import _is_within_dir, resolve_user_task_folder

logger = get_logger(__name__)
router = APIRouter(route_class=trash.NoteRoute)

VIDEO_SIGNED_URL_EXPIRATION_SECONDS = 900
_VIDEO_CONTENT_TYPES = {
    ".mp4": "video/mp4",
    ".avi": "video/x-msvideo",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".webm": "video/webm",
    ".flv": "video/x-flv",
    ".wmv": "video/x-ms-wmv",
    ".ts": "video/mp2t",
}


def _video_content_type(file_name: str) -> str:
    return _VIDEO_CONTENT_TYPES.get(Path(file_name).suffix.lower(), "application/octet-stream")


def _resolve_task_dir(username: str, task_id: str) -> str:
    if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
        raise HTTPException(status_code=400, detail="Invalid task id")
    try:
        return resolve_user_task_folder(username, task_id)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


def _validate_video_name(file_name: str) -> None:
    if (
        not file_name
        or ".." in file_name
        or "/" in file_name
        or "\\" in file_name
        or Path(file_name).name != file_name
    ):
        raise HTTPException(status_code=400, detail="Invalid video file name")
    if Path(file_name).suffix.lower() not in VIDEO_EXTENSIONS:
        raise HTTPException(status_code=400, detail="File is not a video")


@router.get("/task/{task_id}/video-manifest")
def get_video_manifest(
    task_id: str,
    username: str = Depends(get_current_username),
):
    """List the task's video files, newest recording first."""
    task_dir = _resolve_task_dir(username, task_id)
    videos = []
    for entry in UniversalFileHandler.list_file_stats(task_dir):
        path = Path(entry["path"])
        name = path.name
        if name.startswith(".") or path.suffix.lower() not in VIDEO_EXTENSIONS:
            continue
        videos.append(
            {
                "file_name": name,
                "content_type": _video_content_type(name),
                "size": entry["size"],
                "modified_at": entry["modified_at"],
            }
        )
    videos.sort(key=lambda video: (video["modified_at"] is None, -(video["modified_at"] or 0.0), video["file_name"]))
    return {"videos": videos}


@router.api_route("/task/{task_id}/video/{file_name}", methods=["GET", "HEAD"])
def stream_video(
    task_id: str,
    file_name: str,
    request: Request,
    username: str = Depends(get_current_username),
):
    """Stream a task video with HTTP Range support (200/206/416)."""
    task_dir = _resolve_task_dir(username, task_id)
    _validate_video_name(file_name)
    full_path = str(Path(task_dir, file_name))
    if not _is_within_dir(full_path, task_dir):
        raise HTTPException(status_code=400, detail="Invalid video file name")

    info = UniversalFileHandler.get_file_info(full_path)
    if info is None:
        raise HTTPException(status_code=404, detail="Video not found")
    size = int(info["size"])
    media_type = _video_content_type(file_name)

    if path_helper.use_object_storage():
        if request.method == "HEAD":
            logger.debug(
                "Video stream probed",
                extra={
                    "event_domain": "storage",
                    "event_action": "video_stream",
                    "event_outcome": "success",
                    "fields": {"task_id": task_id, "file_name": file_name, "status": 200, "method": "HEAD"},
                },
            )
            return Response(
                status_code=200,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Length": str(size),
                    "Cache-Control": "private",
                },
                media_type=media_type,
            )
        key = info.get("key")
        signed_url = (
            path_helper.UniversalFileHandler._get_s3_service().generate_signed_url(
                key,
                expiration_seconds=VIDEO_SIGNED_URL_EXPIRATION_SECONDS,
            )
            if key
            else None
        )
        if not signed_url:
            raise HTTPException(status_code=502, detail="Failed to generate video access URL")
        logger.debug(
            "Video presigned redirect",
            extra={
                "event_domain": "storage",
                "event_action": "video_stream",
                "event_outcome": "success",
                "fields": {"task_id": task_id, "file_name": file_name, "status": 302},
            },
        )
        return RedirectResponse(
            signed_url,
            status_code=302,
            headers={"Cache-Control": "private, no-store"},
        )

    range_header = request.headers.get("range")
    status_code = 200
    start, end = 0, size - 1
    if range_header is not None:
        parsed = parse_byte_range(range_header, size)
        if parsed is None:
            return Response(
                status_code=416,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes */{size}",
                    "Cache-Control": "private",
                },
                media_type=media_type,
            )
        start, end = parsed
        status_code = 206

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(max(end - start + 1, 0)),
        "Cache-Control": "private",
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    logger.debug(
        "Video stream requested",
        extra={
            "event_domain": "storage",
            "event_action": "video_stream",
            "event_outcome": "success",
            "fields": {"task_id": task_id, "file_name": file_name, "status": status_code, "start": start, "end": end},
        },
    )

    if request.method == "HEAD" or size == 0:
        return Response(status_code=status_code, headers=headers, media_type=media_type)

    chunks = UniversalFileHandler.read_range(full_path, start, end)
    return StreamingResponse(chunks, status_code=status_code, headers=headers, media_type=media_type)
