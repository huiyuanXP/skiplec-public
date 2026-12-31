"""List and read source materials of the caller's finished notes."""

import mimetypes
import os
from urllib.parse import quote

from pydantic import BaseModel

from app.document_parsing.source_files import SubtitleEncodingError, decode_subtitle
from app.document_parsing.task_service import task_manager
from app.kernel import operations as ops
from app.kernel.artifacts import workspace_for_path
from app.notes import source_materials, trash
from app.notes.source_materials import Material, MaterialKind, MaterialRole
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder

MAX_SUBTITLE_BYTES = 2 * 1024 * 1024


class SourceMaterialResponse(BaseModel):
    id: str
    name: str
    kind: MaterialKind
    role: MaterialRole


class NoteMaterialsResponse(BaseModel):
    task_id: str
    title: str
    course_id: str | None
    materials: list[SourceMaterialResponse]


class CourseMaterialsResponse(BaseModel):
    id: str | None
    name: str | None
    notes: list[NoteMaterialsResponse]


class MaterialsLibraryResponse(BaseModel):
    courses: list[CourseMaterialsResponse]


class ListSources(ops.OperationInput):
    pass


@ops.operation(
    "source.list",
    description="List your source materials by course and note. Pass a note's task_id and a material's id to source.read.",
    input=ListSources,
    output=MaterialsLibraryResponse,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=ops.own_account,
)
def list_sources(request: ListSources, call: ops.OperationCall) -> MaterialsLibraryResponse:
    return MaterialsLibraryResponse(**source_materials.materials_library(call.caller.user))


class ReadSource(ops.OperationInput):
    task_id: str
    material_id: str


class SourceContent(BaseModel):
    task_id: str
    workspace: str
    material: SourceMaterialResponse
    media_type: str
    size: int
    content: str | None
    content_omitted: bool
    download_path: str


def _resolve_material(request: ReadSource, caller: ops.OperationCaller) -> Material:
    user = caller.user
    trash.ensure_live_note(user.clerk_user_id, request.task_id)
    files = source_materials.require_note(user, request.task_id)
    materials = source_materials.enumerate_materials(
        user.username, request.task_id, files=files, tasks=task_manager.get_all_tasks(user.clerk_user_id)
    )
    for material in materials:
        if material.id == request.material_id:
            return material
    raise ops.not_found("Material not found")


@ops.operation(
    "source.read",
    description=(
        "Get source metadata, a download path and inline text for subtitles up to 2 MiB. "
        "Use the returned workspace with artifact.list and artifact.get to read parsed slides "
        "(slides.page_analysis) and recordings (recording.transcript)."
    ),
    input=ReadSource,
    output=SourceContent,
    scope="sources:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_resolve_material,
)
def read_source(request: ReadSource, call: ops.OperationCall) -> SourceContent:
    material: Material = call.target
    folder = resolve_user_task_folder(call.caller.user.username, request.task_id)
    path = os.path.join(folder, material.relative_path)
    info = UniversalFileHandler.get_file_info(path, strict=True)
    if info is None:
        raise ops.not_found("Material not found")
    size = info["size"]
    content = None
    if material.role == "subtitle" and size <= MAX_SUBTITLE_BYTES:
        raw = UniversalFileHandler.read_bytes(path, strict=True)
        if raw is None:
            raise ops.not_found("Material not found")
        try:
            content = decode_subtitle(raw)
        except SubtitleEncodingError:
            content = None
    task_id = quote(request.task_id, safe="")
    filename = quote(material.relative_path, safe="")
    return SourceContent(
        task_id=request.task_id,
        workspace=workspace_for_path(folder),
        material=SourceMaterialResponse.model_validate(material, from_attributes=True),
        media_type=mimetypes.guess_type(material.relative_path)[0] or "application/octet-stream",
        size=size,
        content=content,
        content_omitted=content is None,
        download_path=f"/api/html_notes/task/{task_id}/file/{filename}",
    )
