"""Vibe Study API for note explanations and study branches on notes and knowledge points.

Mounted at `/api/vibe-study`. Explanations and branches are generated in the browser through
the pi Agent and its billed provider proxy (`/api/chat/pi`); these routes store and return what
it produced. Retellings are judged here, against the stored content.
Every route is scoped to the authenticated user: a note or knowledge point that belongs to
someone else answers 404, exactly like one that does not exist.
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import ValidationError

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.artifacts import FileArtifactError
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.service import KnowledgeService
from app.llm.purpose_registry import PurposeDefinition, register_purpose
from app.notes import trash
from app.vibe_study import deleted_explanations
from app.vibe_study.artifacts import VibeArtifacts, locked_explanation
from app.vibe_study.branches import note_text, open_tree, owned_point
from app.vibe_study.retell import judge_retell, list_entries
from app.vibe_study.schemas import (
    EXPLANATION_FIELDS,
    RETELL_TARGET,
    BranchDeletion,
    ExplanationBody,
    ExplanationDeletion,
    ExplanationResponse,
    ExplanationVersion,
    NoteTreeBody,
    NoteTreeResponse,
    RetellListResponse,
    RetellMode,
    RetellRequest,
    RetellResult,
    TreeBody,
    TreeResponse,
    snapshot_explanation,
)

register_purpose(PurposeDefinition("vibe_study", needs="tools"))

router = APIRouter(route_class=trash.NoteRoute)


def get_artifacts(current_user: CurrentUser = Depends(get_current_user)) -> VibeArtifacts:
    return VibeArtifacts(current_user.username)


def _note_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _note_staleness(document: dict[str, Any], digest: str) -> bool | None:
    """Whether the note changed since the explanation was written; None when its digest is unknown."""
    noted_digest = document.get("note_sha256")
    if not isinstance(noted_digest, str) or not noted_digest:
        return None
    return noted_digest != digest


def _explanation_version(document: object, digest: str) -> ExplanationVersion | None:
    if not isinstance(document, dict):
        return None
    snapshot = snapshot_explanation(document)
    if snapshot is None:
        return None
    data = {key: snapshot[key] for key in EXPLANATION_FIELDS if key in snapshot}
    return ExplanationVersion(
        **data,
        created_at=snapshot["created_at"],
        stale=_note_staleness(snapshot, digest),
    )


def _explanation_response(stored: dict[str, Any], digest: str) -> ExplanationResponse:
    data = {key: stored[key] for key in EXPLANATION_FIELDS if key in stored}
    return ExplanationResponse(
        **data,
        created_at=stored["created_at"],
        stale=_note_staleness(stored, digest),
        previous=_explanation_version(stored.get("previous"), digest),
    )


def _has_generation(stored: dict[str, Any], generation_id: str) -> bool:
    if stored.get("generation_id") == generation_id:
        return True
    previous = stored.get("previous")
    return isinstance(previous, dict) and previous.get("generation_id") == generation_id


@router.get("/notes/{task_id}/explanation", response_model=ExplanationResponse)
def get_explanation(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    artifacts: VibeArtifacts = Depends(get_artifacts),
) -> ExplanationResponse:
    """The stored explanation of the note; `stale` marks that the note changed after it was written."""
    text = note_text(current_user.username, task_id)
    try:
        stored = artifacts.read_explanation(task_id)
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    if stored is None:
        raise HTTPException(status_code=404, detail="No explanation stored for this note")
    return _explanation_response(stored, _note_digest(text))


@router.put("/notes/{task_id}/explanation", response_model=ExplanationResponse)
def put_explanation(
    task_id: str,
    body: ExplanationBody,
    current_user: CurrentUser = Depends(get_current_user),
    artifacts: VibeArtifacts = Depends(get_artifacts),
) -> ExplanationResponse:
    """Replace the note's explanation, keeping the one it replaces as `previous`."""
    with locked_explanation(current_user.username, task_id):
        text = note_text(current_user.username, task_id)
        digest = _note_digest(text)
        try:
            existing = artifacts.read_explanation(task_id)
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        if body.generation_id is not None and existing is not None and _has_generation(existing, body.generation_id):
            return _explanation_response(existing, digest)
        if "base_created_at" in body.model_fields_set:
            current_created_at = existing.get("created_at") if existing is not None else None
            if body.base_created_at != current_created_at:
                raise HTTPException(
                    status_code=409,
                    detail={"code": "EXPLANATION_CHANGED", "created_at": current_created_at},
                )
        created_at = datetime.now(UTC).isoformat()
        stored = body.model_dump(exclude={"base_created_at"})
        for optional in ("note_sha256", "generation_id"):
            if stored.get(optional) is None:
                stored.pop(optional, None)
        document: dict[str, Any] = {**stored, "created_at": created_at}
        previous: dict[str, Any] | None = None
        if existing is not None:
            if existing.get("output_truncated") is True:
                kept = existing.get("previous")
                previous = snapshot_explanation(kept) if isinstance(kept, dict) else None
            else:
                previous = snapshot_explanation(existing)
        if previous is not None:
            document["previous"] = previous
        try:
            artifacts.write_explanation(task_id, document)
        except FileArtifactError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
    return _explanation_response(document, digest)


@router.delete("/notes/{task_id}/explanation", response_model=ExplanationDeletion)
def delete_explanation(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> ExplanationDeletion:
    """Move the note's current explanation into the trash as its own snapshot, restorable for seven days."""
    text = note_text(current_user.username, task_id)
    try:
        delete_id = deleted_explanations.delete(
            current_user.username,
            current_user.clerk_user_id,
            task_id,
            deleted_explanations.explanation_title(text, task_id),
        )
    except FileArtifactError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    if delete_id is None:
        raise HTTPException(status_code=404, detail="Explanation not found")
    return ExplanationDeletion(success=True, delete_id=delete_id)


@router.get("/notes/{task_id}/tree")
def get_note_tree(
    task_id: str,
    current_user: CurrentUser = Depends(get_current_user),
) -> NoteTreeResponse:
    with open_tree(current_user.username, current_user.clerk_user_id, "note", task_id) as tree:
        return NoteTreeResponse(task_id=task_id, version=tree.version, nodes=tree.visible, hidden_count=tree.hidden_count)


@router.put("/notes/{task_id}/tree")
def put_note_tree(
    task_id: str,
    body: NoteTreeBody,
    current_user: CurrentUser = Depends(get_current_user),
) -> NoteTreeResponse:
    with open_tree(current_user.username, current_user.clerk_user_id, "note", task_id) as tree:
        tree.save(body)
        return NoteTreeResponse(task_id=task_id, version=tree.version, nodes=tree.visible, hidden_count=tree.hidden_count)


@router.delete("/notes/{task_id}/tree/{node_id}")
def delete_note_branch(
    task_id: str,
    node_id: str,
    base_version: int = Query(ge=0),
    current_user: CurrentUser = Depends(get_current_user),
) -> BranchDeletion:
    with open_tree(current_user.username, current_user.clerk_user_id, "note", task_id) as tree:
        return tree.trash(node_id, base_version)


@router.get("/points/{point_id}/tree")
def get_tree(
    point_id: str,
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> TreeResponse:
    canonical = owned_point(current_user.clerk_user_id, service, point_id).id
    with open_tree(current_user.username, current_user.clerk_user_id, "point", canonical) as tree:
        return TreeResponse(
            point_id=canonical, version=tree.version, nodes=tree.visible,
            root_trashed=tree.root_trashed, hidden_count=tree.hidden_count,
        )


@router.put("/points/{point_id}/tree")
def put_tree(
    point_id: str,
    body: TreeBody,
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> TreeResponse:
    canonical = owned_point(current_user.clerk_user_id, service, point_id).id
    with open_tree(current_user.username, current_user.clerk_user_id, "point", canonical) as tree:
        tree.save(body)
        return TreeResponse(
            point_id=canonical, version=tree.version, nodes=tree.visible,
            root_trashed=tree.root_trashed, hidden_count=tree.hidden_count,
        )


@router.delete("/points/{point_id}/tree/{node_id}")
def delete_point_branch(
    point_id: str,
    node_id: str,
    base_version: int = Query(ge=0),
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> BranchDeletion:
    canonical = owned_point(current_user.clerk_user_id, service, point_id).id
    with open_tree(current_user.username, current_user.clerk_user_id, "point", canonical) as tree:
        return tree.trash(node_id, base_version)


@router.get("/notes/{task_id}/retell", response_model=RetellListResponse)
def list_retells(
    task_id: str,
    mode: RetellMode | None = Query(default=None),
    kind: str | None = Query(default=None),
    created_at: str | None = Query(default=None),
    point_id: str | None = Query(default=None),
    reply_id: str | None = Query(default=None),
    current_user: CurrentUser = Depends(get_current_user),
    artifacts: VibeArtifacts = Depends(get_artifacts),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> RetellListResponse:
    """The note's saved retellings, newest first; `kind` and its fields narrow them to one target."""
    target = None
    if kind is not None:
        fields = {"kind": kind, "created_at": created_at, "point_id": point_id, "reply_id": reply_id}
        try:
            target = RETELL_TARGET.validate_python(fields)
        except ValidationError as exc:
            raise HTTPException(status_code=422, detail="Invalid retelling target") from exc
    entries = list_entries(current_user, artifacts, service, task_id, mode, target)
    return RetellListResponse(task_id=task_id, entries=entries)


@router.post("/notes/{task_id}/retell", response_model=RetellResult, status_code=201)
def create_retell(
    task_id: str,
    body: RetellRequest,
    current_user: CurrentUser = Depends(get_current_user),
    artifacts: VibeArtifacts = Depends(get_artifacts),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> RetellResult:
    """Judge a retelling against the stored content, save it and record it as evidence."""
    return judge_retell(current_user, artifacts, service, task_id, body)
