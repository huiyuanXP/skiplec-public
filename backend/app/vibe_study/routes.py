"""Authenticated Vibe Study turns and their saved explanations, branches and retellings."""

from __future__ import annotations

import hashlib
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import ValidationError

from app.agent_sessions import store
from app.agent_sessions.kinds import register_kind
from app.auth.database_errors import database_resuming
from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.artifacts import FileArtifactError
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.service import KnowledgeService
from app.notes import trash
from app.notes.share_helpers import find_note_metadata_for_tasks
from app.notes.trash_store import get_trash_store
from app.persistence.outage import is_database_outage
from app.vibe_study import deleted_explanations, requests
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import note_text, open_tree, owned_point
from app.vibe_study.retell import list_entries
from app.vibe_study.schemas import (
    EXPLANATION_FIELDS,
    RETELL_TARGET,
    BranchDeletion,
    ExplanationDeletion,
    ExplanationResponse,
    ExplanationVersion,
    NoteTreeResponse,
    RetellListResponse,
    RetellMode,
    StudyTurn,
    StudyTurnList,
    StudyTurnRequest,
    TreeResponse,
    snapshot_explanation,
)
from app.vibe_study.turns import KIND, VibeStudyTurnKind

register_kind(VibeStudyTurnKind())

router = APIRouter(route_class=trash.NoteRoute)


@router.get("/turns")
def list_turns(current_user: CurrentUser = Depends(get_current_user)) -> StudyTurnList:
    uid = current_user.clerk_user_id
    try:
        turns = store.open_turns(uid, KIND)
        tasks = {turn.request["task_id"] for turn in turns}
        tasks -= get_trash_store().trashed_note_ids(uid, list(tasks))
        live = find_note_metadata_for_tasks(current_user.username, tasks)
    except Exception as exc:
        if is_database_outage(exc):
            raise database_resuming() from exc
        raise
    return StudyTurnList(turns=[requests.study_turn(turn) for turn in turns if turn.request["task_id"] in live])


@router.post("/notes/{task_id}/turns", status_code=201)
def start_turn(
    task_id: str,
    body: StudyTurnRequest,
    response: Response,
    current_user: CurrentUser = Depends(get_current_user),
    service: KnowledgeService = Depends(get_knowledge_service),
) -> StudyTurn:
    turn, created = requests.begin(current_user, service, task_id, body)
    if not created:
        response.status_code = 200
    return requests.study_turn(turn)


@router.post("/turns/{turn_id}/save")
def save_turn(turn_id: str, current_user: CurrentUser = Depends(get_current_user)) -> StudyTurn:
    return requests.save_again(current_user, turn_id)


@router.delete("/turns/{turn_id}", status_code=204)
def drop_turn(turn_id: str, current_user: CurrentUser = Depends(get_current_user)) -> None:
    requests.drop(current_user, turn_id)


@router.delete("/turns", status_code=204)
def stop_turns(current_user: CurrentUser = Depends(get_current_user)) -> None:
    requests.stop_turns(current_user.clerk_user_id)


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
