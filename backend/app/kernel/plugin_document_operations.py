"""Operations for plugin-authored documents and their user-readable Markdown."""

from __future__ import annotations

import json
from datetime import datetime
from difflib import unified_diff
from functools import partial
from typing import Annotated, Any, Literal, Self

import jsonschema
from pydantic import BaseModel, Field, model_validator

from app.kernel import operations as ops
from app.kernel import plugin_documents as docs
from app.kernel import plugin_registry, validation
from app.kernel.proposals import ProposalPreview, preview
from app.notes.trash_store import get_trash_store

Collection = Annotated[str, Field(max_length=48, pattern=r"^[a-z][a-z0-9]*([_-][a-z0-9]+)*$")]
Key = Annotated[str, Field(max_length=128, pattern=r"^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$")]
Link = Annotated[str, Field(pattern=r"^(note|point|course):[^:\s\x00]{1,256}$")]
PluginId = Annotated[str, Field(max_length=64, pattern=f"^{plugin_registry.PLUGIN_ID}$")]


_document_types: dict[str, jsonschema.Draft202012Validator | None] = {}


def register_document_type(kind: str, data_schema: dict | None) -> None:
    if kind in _document_types:
        raise ValueError(f"{kind}: document type already registered")
    if data_schema is not None:
        jsonschema.Draft202012Validator.check_schema(data_schema)
    _document_types[kind] = jsonschema.Draft202012Validator(data_schema) if data_schema is not None else None


def remove_document_types(plugin_id: str) -> None:
    for kind in list(_document_types):
        if kind.startswith(f"plugin.{plugin_id}."):
            _document_types.pop(kind, None)


class DocumentId(ops.OperationInput):
    document_id: str = Field(min_length=1)


class Page(ops.OperationInput):
    limit: int = Field(default=50, ge=1, le=200)
    offset: int = Field(default=0, ge=0)


class ListPluginDocuments(Page):
    plugin_id: PluginId | None = None
    collection: Collection | None = None
    key: Key | None = None
    link: Link | None = None
    query: str | None = Field(default=None, min_length=1, max_length=256)


class GetPluginDocument(DocumentId):
    version: int | None = Field(default=None, ge=1)


class PluginDocumentHistory(DocumentId, Page):
    pass


class ExportPluginDocument(DocumentId):
    format: Literal["markdown", "json"] = "markdown"


class PutPluginDocument(ops.OperationInput):
    collection: Collection
    key: Key
    title: str = Field(min_length=1, max_length=256, pattern=r"^[^\x00]+$")
    markdown: str
    data: Any = None
    links: list[Link] = Field(max_length=50)
    base_version: int = Field(ge=0)

    @model_validator(mode="after")
    def _check_size(self) -> Self:
        data = json.dumps(self.data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(self.markdown.encode()) + len(data.encode()) > 2 * 1024 * 1024:
            raise ValueError("Markdown and data exceed 2 MiB")
        return self


class RewindPluginDocument(DocumentId):
    version: int = Field(ge=1)
    base_version: int = Field(ge=0)


class PluginDocumentSummary(BaseModel):
    id: str
    plugin_id: str
    collection: str
    key: str
    title: str
    links: list[str]
    version: int
    size: int
    created_at: datetime
    updated_at: datetime


class PluginDocumentList(BaseModel):
    documents: list[PluginDocumentSummary]
    total: int


class PluginDocumentContent(PluginDocumentSummary):
    markdown: str
    data: Any


class PluginDocumentVersion(BaseModel):
    version: int
    title: str
    size: int
    created_at: datetime
    status: str


class PluginDocumentVersions(BaseModel):
    versions: list[PluginDocumentVersion]
    has_more: bool


class PluginDocumentExport(BaseModel):
    file_name: str
    media_type: str
    content: str


class PluginDocumentDeleted(BaseModel):
    success: bool


def _document(request: DocumentId, caller: ops.OperationCaller) -> docs.Row:
    row = docs.find(caller.user.clerk_user_id, request.document_id)
    if not row or not row["visible"] or (caller.plugin_id is not None and row["kind"].split(".")[1] != caller.plugin_id):
        raise ops.not_found("Plugin document not found")
    return row


def _kind(request: PutPluginDocument, caller: ops.OperationCaller) -> str:
    plugin = caller.plugin_id or ""
    if not plugin_registry.valid_id(plugin):
        raise ops.OperationError("invalid_input", 422, "Invalid plugin id")
    return f"plugin.{plugin}.{request.collection}"


_read = partial(
    ops.operation, scope="plugin_documents:read", side_effect="read", mode="sync",
    idempotent=True, undo="none", resolve=_document,
)
_write = partial(ops.operation, scope="plugin_documents:write", side_effect="write", mode="sync")
_save = partial(_write, plugin_only=True, undo="head", idempotent=True, output=PluginDocumentSummary)


@_read(
    "plugin_document.list", input=ListPluginDocuments, output=PluginDocumentList, resolve=ops.own_account,
    description=(
        "List visible plugin documents, optionally filtered by plugin_id, collection, key, link or a "
        "case-insensitive title substring in query. A plugin lists only its own documents."
    ),
)
def list_documents(request: ListPluginDocuments, call: ops.OperationCall) -> PluginDocumentList:
    return PluginDocumentList(**docs.list_documents(call.caller, **request.model_dump()))


@_read(
    "plugin_document.get", input=GetPluginDocument, output=PluginDocumentContent,
    description="Read the current or an earlier document version with its current links.",
)
def get(request: GetPluginDocument, call: ops.OperationCall) -> PluginDocumentContent:
    return PluginDocumentContent(**docs.get(call.caller.user.username, call.target, request.version))


@_read(
    "plugin_document.history", input=PluginDocumentHistory, output=PluginDocumentVersions,
    description="List document versions from newest to oldest.",
)
def history(request: PluginDocumentHistory, call: ops.OperationCall) -> PluginDocumentVersions:
    return PluginDocumentVersions(**docs.history(call.caller.user.username, call.target, request.limit, request.offset))


@_read(
    "plugin_document.export", input=ExportPluginDocument, output=PluginDocumentExport,
    description="Export the current document as Markdown or JSON.",
)
def export(request: ExportPluginDocument, call: ops.OperationCall) -> PluginDocumentExport:
    return PluginDocumentExport(**docs.export(call.caller.user.username, call.target, request.format))


def _validate_document(kind: str, key: str, content: docs.Row, username: str) -> None:
    schema = _document_types.get(kind)
    try:
        error = next(schema.iter_errors(content["data"]), None) if schema is not None else None
    except Exception as exc:
        raise ops.OperationError(
            "unavailable", 503, f"Schema unavailable for {kind}", headers={"Retry-After": "1"}
        ) from exc
    if error is not None:
        path = "data" + error.json_path[1:]
        raise ops.OperationError(
            "invalid_input", 422, f"{path}: {error.message}", details={"path": path, "reason": error.message}
        )
    try:
        if validation.validator_for(kind) is None:
            return
        context = validation.validation_context(docs._workspace(username), validation.ValidationOptions())
        report = validation.validate(validation.Candidate(kind, key, content, {}, context))
        if report.passed:
            return
        details = report.model_dump(mode="json")
    except Exception as exc:
        raise ops.OperationError(
            "unavailable", 503, f"Validator unavailable for {kind}", headers={"Retry-After": "1"}
        ) from exc
    raise ops.OperationError("validation_failed", 422, "Fix the reported errors and submit again.", details=details)


@_save(
    "plugin_document.put", input=PutPluginDocument, resolve=_kind,
    description="Save content and links. Use base_version 0 to create or the current version to update.",
)
def put(request: PutPluginDocument, call: ops.OperationCall) -> PluginDocumentSummary:
    content = request.model_dump(include={"title", "markdown", "data"})
    _validate_document(call.target, request.key, content, call.caller.user.username)
    saved = docs.put(call.caller.user, call.target, request.key, content, request.links, request.base_version)
    return PluginDocumentSummary(**saved)


@preview("plugin_document.put")
def preview_put(request: PutPluginDocument, target: str, caller: ops.OperationCaller) -> ProposalPreview:
    current = docs.current_markdown(caller.user, target, request.key)
    patch = unified_diff(current.splitlines(keepends=True), request.markdown.splitlines(keepends=True),
                         fromfile="current", tofile="proposed")
    diff = "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in patch)
    return ProposalPreview(diff)


@_save(
    "plugin_document.rewind", input=RewindPluginDocument, resolve=_document,
    description="Restore an earlier version's title and content while keeping current links.",
)
def rewind(request: RewindPluginDocument, call: ops.OperationCall) -> PluginDocumentSummary:
    return PluginDocumentSummary(**docs.rewind(call.caller.user, call.target, request.version, request.base_version))


@_write(
    "plugin_document.delete", input=DocumentId, output=PluginDocumentDeleted, resolve=_document,
    idempotent=False, undo="trash", description="Move a plugin document to the trash.",
)
def delete(request: DocumentId, call: ops.OperationCall) -> PluginDocumentDeleted:
    if not get_trash_store().trash(call.caller.user.clerk_user_id, "plugin_document", call.target["id"]):
        raise ops.not_found("Plugin document not found")
    return PluginDocumentDeleted(success=True)
