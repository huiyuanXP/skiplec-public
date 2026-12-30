"""Artifact addresses, discovery and links to Operation results."""

import json
import re
from collections.abc import Iterator
from functools import cache
from typing import Any
from urllib.parse import quote, unquote

import mcp_types as types
from mcp.shared.exceptions import MCPError

from app.core.errors import capture_error
from app.kernel import operations as ops
from app.kernel.artifact_operations import ArtifactContent, ArtifactList
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.retention import workspace_owned_by
from app.notes.source_operations import MaterialsLibraryResponse
from app.shared.user_paths import resolve_user_task_folder

URI_TEMPLATE = "skiplec://artifacts/{workspace}/{kind}/{key}/{version}"
RESOURCE_NOT_FOUND = -32002
_PAGE_SIZE = 100
_SEGMENT = r"((?:[A-Za-z0-9_.~-]|%[0-9a-fA-F]{2})+)"
_URI = re.compile(rf"skiplec://artifacts/{_SEGMENT}/{_SEGMENT}/{_SEGMENT}/(head|[1-9][0-9]{{0,18}})")


def artifact_uri(workspace: str, kind: str, key: str, version: int | None = None) -> str:
    return URI_TEMPLATE.format(
        workspace=quote(workspace, safe=""),
        kind=quote(kind, safe=""),
        key=quote(key, safe=""),
        version="head" if version is None else version,
    )


def parse_artifact_uri(uri: str) -> dict[str, Any]:
    match = _URI.fullmatch(uri)
    if not match:
        raise MCPError(types.INVALID_PARAMS, "Invalid artifact URI")
    try:
        workspace, kind, key = (unquote(part, errors="strict") for part in match.groups()[:3])
    except UnicodeDecodeError as exc:
        raise MCPError(types.INVALID_PARAMS, "Invalid artifact URI encoding") from exc
    version = None if match[4] == "head" else int(match[4])
    if (
        "\x00" in workspace + kind + key
        or ".." in workspace.replace("\\", "/").split("/")
        or (version and version > 2**63 - 1)
    ):
        raise MCPError(types.INVALID_PARAMS, "Invalid artifact URI")
    return {"workspace": workspace, "kind": kind, "key": key, "version": version}


def read_resource(caller: ops.OperationCaller, uri: str) -> types.ReadResourceResult:
    result: ArtifactContent = ops.execute_operation("artifact.get", parse_artifact_uri(uri), caller)
    if result.content_omitted:
        size = result.artifact.size
        label = f"{size} bytes" if size is not None else "size unknown"
        raise MCPError(RESOURCE_NOT_FOUND, f"Content unavailable ({label}). Inline limit is 5 MiB.")
    mime = result.artifact.media_type
    if result.encoding == "base64":
        return types.ReadResourceResult(
            contents=[types.BlobResourceContents(uri=uri, mime_type=mime, blob=result.content)]
        )
    text = json.dumps(result.content, ensure_ascii=False) if result.encoding == "json" else result.content
    return types.ReadResourceResult(contents=[types.TextResourceContents(uri=uri, mime_type=mime, text=text)])


def list_resources(caller: ops.OperationCaller, cursor: str | None) -> types.ListResourcesResult:
    if not caller.allows("artifacts:read") or (caller.workspaces is None and not caller.allows("sources:read")):
        return types.ListResourcesResult(resources=[])
    if cursor is not None and not re.fullmatch(r"[0-9]{1,18}", cursor):
        raise MCPError(types.INVALID_PARAMS, "Invalid resource cursor")
    offset = int(cursor or 0)
    end = offset + _PAGE_SIZE
    resources: list[types.Resource] = []
    if caller.workspaces is not None:
        total = 0
        for workspace in sorted(caller.workspaces):
            # A single cursor spans all workspaces, including empty ones.
            remaining = _PAGE_SIZE - len(resources)
            page: ArtifactList = ops.execute_operation(
                "artifact.list",
                {"workspace": workspace, "offset": max(0, offset - total), "limit": max(1, remaining)},
                caller,
            )
            total += page.total
            if remaining:
                resources.extend(
                    types.Resource(
                        uri=artifact_uri(item.workspace, item.kind, item.key),
                        name=f"{item.kind}/{item.key}",
                        mime_type=item.media_type,
                        size=item.size,
                    )
                    for item in page.artifacts
                )
            if total > end:
                break
    else:
        library: MaterialsLibraryResponse = ops.execute_operation("source.list", {}, caller)
        notes = [note for course in library.courses for note in course.notes]
        total = len(notes)
        for note in notes[offset:end]:
            folder = resolve_user_task_folder(caller.user.username, note.task_id)
            workspace = workspace_for_task_folder(folder)
            resources.append(
                types.Resource(uri=artifact_uri(workspace, "note.final", "note"), name=note.task_id, title=note.title)
            )
    return types.ListResourcesResult(resources=resources, next_cursor=str(end) if end < total else None)


def _references(value: Any, workspace: str | None = None) -> Iterator[tuple[str | None, str, str, int]]:
    if isinstance(value, dict):
        workspace = value.get("workspace") or workspace
        kind, key, version = value.get("kind"), value.get("key"), value.get("version")
        if isinstance(kind, str) and kind and isinstance(key, str) and key and type(version) is int and version > 0:
            yield workspace, kind, key, version
        for child in value.values():
            yield from _references(child, workspace)
    elif isinstance(value, list):
        for child in value:
            yield from _references(child, workspace)


def resource_links(
    caller: ops.OperationCaller,
    op: ops.Operation,
    arguments: dict[str, Any],
    result: dict[str, Any],
    group_id: str | None,
) -> list[types.ResourceLink]:
    if not caller.allows("artifacts:read"):
        return []

    @cache
    def request_workspace() -> str | None:
        # Workspace lookup can involve storage. Resolve it only for incomplete references.
        return ops.operation_workspace(op.input.model_validate(arguments), caller)

    def references() -> Iterator[tuple[str | None, str, str, int]]:
        yield from _references(result)
        if group_id:
            # A failed lookup after a committed write must not invite a duplicate submission.
            try:
                checkpoints = get_artifact_store().list_checkpoints_by_group(group_id)
            except Exception as exc:
                capture_error(exc, context="mcp.checkpoint_links")
                return
            for item in checkpoints:
                yield item.workspace, item.artifact_kind, item.artifact_key, item.version_after

    links: dict[str, types.ResourceLink] = {}
    for workspace, kind, key, version in references():
        workspace = workspace or request_workspace()
        if not isinstance(workspace, str) or not workspace_owned_by(workspace, caller.user.username):
            continue
        if ".." in workspace.replace("\\", "/").split("/") or "\x00" in workspace + kind + key:
            continue
        if caller.workspaces is not None and workspace not in caller.workspaces:
            continue
        uri = artifact_uri(workspace, kind, key, version)
        links[uri] = types.ResourceLink(uri=uri, name=f"{kind}/{key}")
        if len(links) == _PAGE_SIZE:
            break
    return list(links.values())
