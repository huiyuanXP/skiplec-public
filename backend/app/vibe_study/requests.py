"""Validate study operations, dispatch one active turn per operation and retry saved answers."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Collection
from dataclasses import replace

from fastapi import HTTPException

from app.agent_sessions import runtime, store
from app.agent_sessions.store import Turn
from app.auth.dependencies import CurrentUser
from app.gateway.capabilities import Capability
from app.learning.service import KnowledgeService
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch, validate_thinking
from app.llm.model_source import agent_provider_id
from app.notes.trash import ensure_live_note
from app.persistence.locking import named_lock
from app.vibe_study.artifacts import VibeArtifacts
from app.vibe_study.branches import note_text, open_tree, owned_point
from app.vibe_study.retell import resolve_subject
from app.vibe_study.schemas import (
    BranchInput,
    CardAnswer,
    FollowInput,
    PointBranchTarget,
    RetellInput,
    StudyInput,
    StudyTurn,
    StudyTurnRequest,
)
from app.vibe_study.turns import KIND, request_payload, save_failure, store_output, study_input


def study_turn(turn: Turn) -> StudyTurn:
    result = turn.result or {}
    return StudyTurn(
        id=turn.id,
        task_id=turn.request["task_id"],
        status=turn.status,
        lost=turn.lost,
        scope=turn.request["scope"],
        model=turn.request["model"],
        provider=turn.request.get("provider"),
        thinking=turn.request.get("thinking"),
        input=study_input(turn),
        error=result.get("error"),
        error_kind=result.get("error_kind"),
        save_error=result.get("save_error"),
        output=result.get("meta", {}).get("output") if turn.status == "completed" else None,
    )


def _session_id(uid: str, task_id: str, action: StudyInput) -> str:
    key: tuple[object, ...]
    if isinstance(action, (BranchInput, FollowInput)):
        tree = ("point", action.point_id) if action.point_id else ("note", task_id)
        if isinstance(action, BranchInput):
            anchor = action.anchor
            key = (tree, action.parent_id, anchor.text, anchor.source, anchor.turn_id, anchor.start, action.question)
        else:
            key = (tree, action.card_id)
    elif isinstance(action, RetellInput):
        key = (task_id, action.mode, action.target.model_dump())
    else:
        key = (task_id,)
    identity = json.dumps((uid, action.kind, key), sort_keys=True)
    return "vibe:" + hashlib.sha256(identity.encode()).hexdigest()[:48]


def _validate_tree(user: CurrentUser, task_id: str, action: BranchInput | FollowInput, model: str) -> None:
    with open_tree(
        user.username, user.clerk_user_id, "point" if action.point_id else "note", action.point_id or task_id
    ) as tree:
        tree.with_reply(action, CardAnswer(id=action.reply_id, answer="", model=model, created_at="pending"))


def _validate(user: CurrentUser, service: KnowledgeService, task_id: str, body: StudyTurnRequest) -> None:
    uid = user.clerk_user_id
    note_text(user.username, task_id)
    if body.scope.task_id != task_id:
        raise HTTPException(422, "Document scope must match the note")
    action = body.input
    if isinstance(action, (BranchInput, FollowInput)):
        if action.point_id:
            action.point_id = owned_point(uid, service, action.point_id).id
        _validate_tree(user, task_id, action, body.model)
    elif isinstance(action, RetellInput):
        subject = resolve_subject(user, VibeArtifacts(user.username), service, task_id, action.target)
        if subject is None:
            raise HTTPException(409, "The content being retold changed or was removed")
        if isinstance(action.target, PointBranchTarget) and subject.point_id:
            action.target.point_id = subject.point_id


def _start(user: CurrentUser, service: KnowledgeService, task_id: str, body: StudyTurnRequest) -> tuple[Turn, bool]:
    if runtime.draining():
        raise HTTPException(503, "Server is shutting down")
    uid = user.clerk_user_id
    _validate(user, service, task_id, body)
    session_id = _session_id(uid, task_id, body.input)
    # Keep the check and insert together when two tabs submit the same operation.
    with named_lock(f"agent-session:{session_id}"):
        previous = next((turn for turn in store.open_turns(uid, KIND) if turn.session_id == session_id), None)
        if previous and (previous.active or previous.id == body.turn_id):
            return previous, False
        # open_turns includes a completed turn only while its output awaits saving.
        if previous and previous.status == "completed":
            if isinstance(body.input, RetellInput):
                if study_input(previous) == body.input:
                    return _retry_save(user, previous.id), False
            else:
                _retry_save(user, previous.id)
                if isinstance(body.input, (BranchInput, FollowInput)):
                    # The saved answer may have filled the last slot on the card or tree.
                    _validate_tree(user, task_id, body.input, body.model)

        # Saving a paid answer needs no model, so only a turn that will call one checks the choice.
        resolve_endpoint_for_dispatch(uid, body.provider, body.model, needs=Capability.SESSION)
        validate_thinking(uid, body.provider, body.model, body.thinking)
        try:
            return store.start(
                turn_id=body.turn_id,
                session_id=session_id,
                conversation_id=None,
                clerk_user_id=uid,
                kind=KIND,
                provider=agent_provider_id(body.provider) or "pi",
                request=request_payload(task_id, body),
                owner=runtime.owner_id(),
            )
        except store.SessionBusyError as exc:
            return exc.turn, False
        except PermissionError:
            raise HTTPException(409, "Turn id is already in use") from None


def begin(user: CurrentUser, service: KnowledgeService, task_id: str, body: StudyTurnRequest) -> tuple[Turn, bool]:
    turn = store.get(body.turn_id)
    created = False
    if turn is None:
        turn, created = _start(user, service, task_id, body)
    if turn.clerk_user_id != user.clerk_user_id or turn.kind != KIND:
        raise HTTPException(409, "Turn id is already in use")
    if turn.status == "queued":
        # A deletion between the route guard and the insert may have missed this turn.
        try:
            ensure_live_note(turn.clerk_user_id, turn.request["task_id"])
        except HTTPException as exc:
            if exc.status_code == 404:
                runtime.stop_turn(turn.id, turn.clerk_user_id)
            raise
        runtime.dispatch_turn(turn)
    return turn, created


def _retry_save(user: CurrentUser, turn_id: str) -> Turn:
    uid = user.clerk_user_id
    with named_lock(f"agent-turn:{turn_id}"):
        turn = store.get(turn_id, uid)
        if turn is None or turn.kind != KIND:
            raise HTTPException(404, "Turn not found")
        result = turn.result or {}
        meta = result.get("meta", {})
        pending = meta.get("output")
        if turn.status != "completed" or not result.get("save_error") or pending is None:
            return turn
        try:
            output = store_output(turn, pending)
        except Exception as exc:
            reason = save_failure(exc)
            if reason is None:
                raise HTTPException(404, "Note not found") from exc
            raise HTTPException(503, reason) from exc
        store.discard(turn.id, uid)
        return replace(turn, result={**result, "meta": {**meta, "output": output}, "save_error": None})


def save_again(user: CurrentUser, turn_id: str) -> StudyTurn:
    return study_turn(_retry_save(user, turn_id))


def _stop(turn: Turn) -> Turn | None:
    current = runtime.stop_turn(turn.id, turn.clerk_user_id)
    if current is not None and current.lost:
        # A lost worker can renew a failed lease. Fence it, or stop its revived run if renewal won.
        with store.transaction() as tx:
            stopped = tx.execute(
                """UPDATE agent_turns SET status = 'stopped', lost = FALSE, result = result - 'error'
                WHERE id = :id AND clerk_user_id = :uid AND kind = :kind AND lost""",
                {"id": turn.id, "uid": turn.clerk_user_id, "kind": KIND},
            )
        return None if stopped else runtime.stop_turn(turn.id, turn.clerk_user_id)
    return current


def drop(user: CurrentUser, turn_id: str) -> None:
    uid = user.clerk_user_id
    with named_lock(f"agent-turn:{turn_id}"):
        turn = store.get(turn_id, uid)
        if turn is None or turn.kind != KIND:
            return
        if turn.active or turn.lost:
            # Settlement may win the race with stop, leaving a failure in the recovery list.
            settled = _stop(turn)
            if settled is None or settled.status == "stopped":
                return
        store.discard(turn.id, uid)


def stop_turns(clerk_user_id: str, task_ids: Collection[str] | None = None) -> None:
    for turn in store.open_turns(clerk_user_id, KIND):
        if (turn.active or turn.lost) and (task_ids is None or turn.request["task_id"] in task_ids):
            _stop(turn)
