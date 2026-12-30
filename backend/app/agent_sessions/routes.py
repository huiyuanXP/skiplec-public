"""Authenticated, resumable Agent turn streams."""

import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.agent_sessions import node_process, runtime, store
from app.auth.database_errors import database_resuming
from app.auth.dependencies import get_current_user_id
from app.persistence.outage import is_database_outage

router = APIRouter()
PING_SECONDS = 15.0
STALE_GRACE_SECONDS = 3.0
PAGE_SIZE = 500


def _data(**payload: Any) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


async def _stream(turn: store.Turn, after: int) -> AsyncIterator[str]:
    last_status = None
    stale_since = None
    delay = 0.1
    ping = time.monotonic() + PING_SECONDS
    with runtime.subscribe(turn.id) as wake:
        while runtime.drain_remaining() > 0:
            wake.clear()
            try:
                # Read status before the page so a terminal snapshot includes its final events.
                current = await run_in_threadpool(store.get, turn.id, turn.clerk_user_id)
                if current is None:
                    return
                if current.stale:
                    if stale_since is None:
                        stale_since = time.monotonic()
                    elif time.monotonic() - stale_since >= STALE_GRACE_SECONDS:
                        await run_in_threadpool(runtime.settle_expired, current)
                        continue
                else:
                    stale_since = None
                if current.active and current.status != last_status:
                    yield _data(type="status", status=current.status)
                    last_status = current.status
                    ping = time.monotonic() + PING_SECONDS
                page = await run_in_threadpool(store.read_events, turn.id, after, PAGE_SIZE)
                for after, event in page:
                    yield _data(seq=after, event=event)
                if page:
                    ping = time.monotonic() + PING_SECONDS
                    delay = 0.1
                if len(page) == PAGE_SIZE:
                    continue
                if not current.active:
                    yield _data(
                        type="settled", turn_id=turn.id, status=current.status, lost=current.lost, result=current.result
                    )
                    return
            except Exception as exc:
                if not is_database_outage(exc):
                    raise
            if time.monotonic() >= ping:
                yield ": ping\n\n"
                ping = time.monotonic() + PING_SECONDS
            try:
                await asyncio.wait_for(wake.wait(), min(delay, ping - time.monotonic(), runtime.drain_remaining()))
                delay = 0.1
            except TimeoutError:
                delay = min(delay * 1.5, 1.0)


def _lookup(turn_id: str, user_id: str, *, stop: bool = False) -> store.Turn:
    try:
        turn = runtime.stop_turn(turn_id, user_id) if stop else store.get(turn_id, user_id)
    except Exception as exc:
        if is_database_outage(exc):
            raise database_resuming() from exc
        raise
    if turn is None:
        raise HTTPException(404, "Turn not found")
    return turn


@router.get("/{turn_id}/events")
def events(turn_id: str, after: int = Query(0, ge=0), user_id: str = Depends(get_current_user_id)) -> StreamingResponse:
    return StreamingResponse(
        _stream(_lookup(turn_id, user_id), after),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/{turn_id}/stop")
def stop(turn_id: str, user_id: str = Depends(get_current_user_id)) -> dict[str, str]:
    turn = _lookup(turn_id, user_id, stop=True)
    return {"turn_id": turn.id, "status": turn.status}


@router.post("/warm", status_code=204)
def warm(user_id: str = Depends(get_current_user_id)) -> None:
    if runtime.draining():
        raise HTTPException(503, "Server is shutting down")
    node_process.prewarm()
