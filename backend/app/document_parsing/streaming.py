"""
SSE streaming generators for note generation.

Provides Server-Sent Event generators for streaming note content
to the frontend in real-time: v1 (single writer, or chaptered with live
outline and chapter drafts), v2 (chunk-based), and single-chapter
regeneration of a chaptered note.
"""

import json
import os
import queue
import re
import threading
import time
from collections import deque
from collections.abc import AsyncIterator, Callable, Generator, Iterable, Mapping
from dataclasses import dataclass, replace
from functools import partial
from typing import Any, TypeVar, cast

import anyio
import anyio.to_thread
from starlette.responses import StreamingResponse
from starlette.types import Message, Receive, Scope, Send

from app.core.errors import capture_error
from app.document_parsing.task_service import TERMINAL_STATUSES, TaskStatus, TaskType, task_manager
from app.gateway.capabilities import Capability
from app.gateway.errors import (
    AgentProviderError,
    BillingBlockedError,
    EndpointNotConfiguredError,
    GatewayError,
    GatewayNotFoundError,
)
from app.kernel.artifacts import best_effort_record
from app.kernel.pending_outputs import settle_outputs
from app.llm.endpoint_config_service import (
    BuiltinEndpointNotConfiguredError,
    EndpointNotFoundError,
    resolve_endpoint_for_dispatch,
)
from app.llm.gpt_handler import gpt_handler
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered.merge import finalize_single_note
from app.note_generation.chaptered.models import Chapter, Outline, RunManifest
from app.note_generation.chaptered.pipeline import (
    OutlinePlan,
    finish_generation,
    generate_chaptered_note,
    outline_event,
    pause_generation,
    plan_outline,
    save_outline_plan,
)
from app.note_generation.chaptered.regenerate import ChapterRegenerationFailed, RegeneratedChapter, regenerate_chapter
from app.note_generation.chaptered.writer import GenerationCancelled, parts_dir
from app.note_generation.generate_note import get_lecture_name
from app.note_generation.poml_note_generator import generate_markdown_note_stream
from app.note_generation.stepwise.pipeline import StepFailed, StepwiseResult, run_stepwise_regeneration
from app.note_generation.stepwise.plan import RegeneratePlan, RegenerationContext
from app.notes import generated_notes, note_store
from app.notes.note_helpers import (
    _find_note_md_file,
    _get_task_lock,
)
from app.persistence import outage
from app.persistence.outage import is_database_outage, settle
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler
from app.transcription.settings_service import TranscriptionSelection

logger = get_logger(__name__)

T = TypeVar("T")
_SENTINEL_DONE = object()
_STREAM_CLOSED = object()
_TASK_CANCELLED_EVENT = f"data: {json.dumps({'type': 'error', 'message': 'Task was deleted or cancelled'})}\n\n"
HEARTBEAT_INTERVAL_S = 15.0
_STEPWISE_CANCEL_WAIT_SECONDS = 45.0
_SAVE_PATIENCE_SECONDS = 30.0
_STEPWISE_DATABASE_OUTAGE_MESSAGE = (
    "The database was unavailable. Your previous note is unchanged and the finished chapters are kept; "
    "try again to continue."
)


class _SaveReplaceClosed(Exception):
    """The task was cancelled, failed or deleted before its note body could be replaced."""


def _fail_task(task_id: str, message: str) -> str:
    """Return the task's bounded error text for the live stream."""
    message = message[:1000]
    settle(
        lambda: task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=message),
        f"fail task {task_id}",
    )
    return message


def _next_or_closed(stream: Generator[T, None, None]) -> T | object:
    return next(stream, _STREAM_CLOSED)


def _finish_sync_stream(stream: Generator[T, None, None], *, finish_on_disconnect: bool) -> None:
    """Run the generator to its end when asked, then close it; both steps are idempotent."""
    try:
        if finish_on_disconnect:
            deque(stream, maxlen=0)
    finally:
        stream.close()


async def iterate_sync_stream(
    stream: Generator[T, None, None], *, finish_on_disconnect: bool = False
) -> AsyncIterator[T]:
    """Iterate a synchronous SSE generator through the thread pool and finish it there.

    Starlette's sync response iterator only moves ``next()`` to the thread pool. This
    async iterator also moves the teardown to the thread pool; ``SyncStreamingResponse``
    awaits its completion from the response lifecycle. ``finish_on_disconnect`` runs the
    generator's remaining part before closing it, so a disconnected client leaves the work
    running to completion.
    """
    try:
        while True:
            chunk = await anyio.to_thread.run_sync(_next_or_closed, stream)
            if chunk is _STREAM_CLOSED:
                return
            yield cast(T, chunk)
    finally:
        with anyio.CancelScope(shield=True):
            await anyio.to_thread.run_sync(
                partial(_finish_sync_stream, stream, finish_on_disconnect=finish_on_disconnect)
            )


class SyncStreamingResponse(StreamingResponse):
    """Streaming response whose sync generator runs and tears down in the thread pool.

    Starlette's sync response iterator runs ``next()`` in the thread pool and relies on
    generator finalization for ``close()``. Owning the generator here lets the response
    explicitly await teardown from the thread pool in a shielded ``finally``, so a
    disconnected request task stays alive until teardown finishes even when cancellation
    lands while the response is waiting for a client send. ``finish_on_disconnect`` runs
    the generator's remaining part in the thread pool before closing it; otherwise teardown
    closes the generator at once.

    ``on_disconnect`` runs as soon as the client leaves, while teardown still waits for the
    current ``next()`` to return.
    """

    def __init__(
        self,
        content: Generator[str, None, None],
        *,
        status_code: int = 200,
        headers: Mapping[str, str] | None = None,
        media_type: str | None = None,
        on_disconnect: Callable[[], None] | None = None,
        finish_on_disconnect: bool = False,
    ) -> None:
        self._sync_stream = content
        self._on_disconnect = on_disconnect
        self._finish_on_disconnect = finish_on_disconnect
        super().__init__(
            content=iterate_sync_stream(content, finish_on_disconnect=finish_on_disconnect),
            status_code=status_code,
            headers=headers,
            media_type=media_type,
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def watched_receive() -> Message:
            message = await receive()
            if message["type"] == "http.disconnect" and self._on_disconnect is not None:
                self._on_disconnect()
            return message

        try:
            await super().__call__(scope, watched_receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(
                    partial(
                        _finish_sync_stream,
                        self._sync_stream,
                        finish_on_disconnect=self._finish_on_disconnect,
                    )
                )
                close_iterator = getattr(self.body_iterator, "aclose", None)
                if callable(close_iterator):
                    await close_iterator()


def _stream_task_was_deleted(task_id: str) -> bool:
    task = task_manager.get_task(task_id, strict=True)
    return not task or task.status == TaskStatus.CANCELLED


def _public_error_message(
    error: BaseException,
    types: tuple[type[BaseException], ...] = (GatewayError, BuiltinEndpointNotConfiguredError),
) -> str | None:
    """Only expose errors whose messages are intended for the caller."""
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, (EndpointNotFoundError, GatewayNotFoundError)) or isinstance(current, types):
            return str(current).strip() or None
        current = current.__cause__ or current.__context__
    return None


def _note_stream_failure(task_id: str, error: Exception, context: str) -> str:
    """Send the same public failure to the live stream and to clients restoring the task."""
    message = _public_error_message(error)
    if message is None:
        capture_error(error, context=context)
        message = "An internal error occurred during note generation"
    logger.error(
        "Streaming note generation failed",
        exc_info=error,
        extra={
            "event_domain": "processing",
            "event_action": context.replace("-", "_"),
            "event_outcome": "failure",
        },
    )
    message = _fail_task(task_id, message)
    return f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"


_OUTLINE_PART_NAMES = ("source_index.json", "outline.json", "outline.meta.json")


def backup_outline_parts(task_folder: str) -> dict[str, str | None]:
    """Snapshot the outline parts before a replacement, strictly reading object-backed task files."""
    backups: dict[str, str | None] = {}
    for name in _OUTLINE_PART_NAMES:
        path = os.path.join(parts_dir(task_folder), name)
        strict = UniversalFileHandler._get_s3_key_from_path(path) is not None
        backups[name] = UniversalFileHandler.read_file(path, strict=strict)
    return backups


def restore_outline_parts(task_folder: str, backups: Mapping[str, str | None]) -> None:
    """Restore outline parts from ``backups``; all parts are attempted before raising the first failure."""
    failures: list[Exception] = []
    for name, content in backups.items():
        path = os.path.join(parts_dir(task_folder), name)
        try:
            if content is None:
                if not UniversalFileHandler.remove(path):
                    raise OSError(f"Failed to remove {name}")
            else:
                require_sync = UniversalFileHandler._get_s3_key_from_path(path) is not None
                if not UniversalFileHandler.write_file(path, content, require_s3_sync=require_sync):
                    raise OSError(f"Failed to restore {name}")
        except Exception as exc:
            failures.append(exc)
    if failures:
        raise failures[0]


def replace_outline_files(task_folder: str, plan: OutlinePlan) -> None:
    """Save ``plan`` as the outline parts, restoring the previous files when any write fails."""
    backups = backup_outline_parts(task_folder)
    try:
        save_outline_plan(task_folder, plan)
    except Exception:
        try:
            restore_outline_parts(task_folder, backups)
        except Exception:
            logger.error("Failed to restore note_parts after outline save failure", exc_info=True)
        raise


def _iter_with_heartbeat(
    iterable: Iterable[T],
    heartbeat_interval: float = 15.0,
    heartbeat_payload: T = ": ping\n\n",  # type: ignore[assignment]
) -> Generator[T, None, None]:
    """Iterate over an iterable/generator, yielding heartbeat items if waiting exceeds heartbeat_interval."""
    item_queue: queue.Queue = queue.Queue()
    stop_event = threading.Event()

    def _producer() -> None:
        try:
            for item in iterable:
                if stop_event.is_set():
                    break
                item_queue.put((True, item))
            item_queue.put((True, _SENTINEL_DONE))
        except BaseException as exc:
            item_queue.put((False, exc))

    producer_thread = threading.Thread(target=_producer, daemon=True)
    producer_thread.start()

    try:
        while True:
            try:
                ok, val = item_queue.get(timeout=heartbeat_interval)
                if not ok:
                    raise val
                if val is _SENTINEL_DONE:
                    break
                yield val
            except queue.Empty:
                yield heartbeat_payload
    finally:
        stop_event.set()


def _resolve_stream_provider(
    provider: str,
    clerk_user_id: str | None,
    model: str,
) -> str:
    if not clerk_user_id:
        return provider
    provider_config = gpt_handler.get_endpoint_config(clerk_user_id, provider, model)
    return provider_config.endpoint_id


def _mark_task_failed_on_disconnect(task_id: str, label: str) -> None:
    """Mark a task as failed when the SSE client disconnects.

    A secondary storage failure must leave ASGI teardown free to finish.
    """
    try:
        task = task_manager.get_task(task_id)
    except Exception:
        task = None
    if task is not None and task.status in TERMINAL_STATUSES:
        logger.warning(
            "Client disconnected during %s for task %s after terminal status %s",
            label,
            task_id,
            task.status.value,
        )
        return
    logger.warning("Client disconnected during %s for task %s", label, task_id)
    try:
        _fail_task(task_id, "Connection lost during note generation. Please retry.")
    except Exception as cleanup_err:
        logger.error("Failed to mark task %s as failed on disconnect: %s", task_id, cleanup_err)


def _split_markdown_into_chunks(content: str) -> list[dict]:
    """Split markdown content into chunks by top-level headers (H1 or H2).

    Returns a list of dicts with keys: chunk_index, title, content.
    """
    if not content.strip():
        return [{"chunk_index": 0, "title": "", "content": ""}]

    # Try splitting by H1 first, fall back to H2
    h1_pattern = re.compile(r"^(# .+)$", re.MULTILINE)
    h2_pattern = re.compile(r"^(## .+)$", re.MULTILINE)

    header_pattern = h1_pattern
    header_prefix_len = 2  # "# "
    if not h1_pattern.search(content):
        header_pattern = h2_pattern
        header_prefix_len = 3  # "## "

    matches = list(header_pattern.finditer(content))

    if not matches:
        return [{"chunk_index": 0, "title": "", "content": content}]

    chunks: list[dict] = []

    # Content before the first header (preamble)
    if matches[0].start() > 0:
        preamble = content[: matches[0].start()].strip()
        if preamble:
            chunks.append({"chunk_index": 0, "title": "", "content": preamble})

    for i, match in enumerate(matches):
        title = match.group(1)[header_prefix_len:].strip()
        start = match.start()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(content)
        chunk_content = content[start:end].strip()
        chunks.append(
            {
                "chunk_index": len(chunks),
                "title": title,
                "content": chunk_content,
            }
        )

    return chunks


def generate_note_stream_v2_sse(
    task_folder: str,
    model: str,
    language: str,
    max_tokens: int,
    provider: str,
    task_id: str,
    username: str,
    clerk_user_id: str | None = None,
    *,
    base_version: int,
) -> Generator[str, None, None]:
    """
    SSE v2 generator with chunk-based streaming.

    Collects the full content from the underlying stream, splits it into
    chunks by header, then emits chunk_start / chunk_content / chunk_done
    events for each chunk. ``base_version`` is the note version when the task
    started; the generated note becomes the current body only when the note is
    still at that version, otherwise the user's body stays current and the
    generated draft joins version history with ``done.kept_current`` true.

    SSE event types:
    - start: Generation started
    - chunk_start: A chunk (section) begins, includes chunk_index, total_chunks, title
    - chunk_content: Content token for a chunk
    - chunk_done: A chunk is complete, includes progress
    - done: All chunks complete, includes final_content, total_chunks and kept_current when the user's body was kept
    - error: Error occurred
    """
    full_content = ""
    had_error = False

    try:
        provider = _resolve_stream_provider(provider, clerk_user_id, model)
        # Signal start
        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"

        # Collect content from the underlying stream, forwarding tokens as chunk_content
        # During streaming we emit raw chunk_content events (chunk_index=0 as placeholder)
        for chunk in _iter_with_heartbeat(
            generate_markdown_note_stream(
                task_folder=task_folder,
                model=model,
                language=language,
                max_tokens=max_tokens,
                provider=provider,
                clerk_user_id=clerk_user_id or "",
                task_id=task_id,
            )
        ):
            if chunk == ": ping\n\n":
                yield chunk
                continue
            if chunk == "[DONE]":
                break
            elif chunk.startswith("[ERROR]:"):
                error_msg = _fail_task(task_id, chunk[8:].strip())
                yield f"data: {json.dumps({'type': 'error', 'message': error_msg})}\n\n"
                had_error = True
                break
            elif chunk.startswith("[USAGE]:"):
                continue
            elif chunk.startswith("[FINAL]:"):
                full_content = chunk.removeprefix("[FINAL]:")
            else:
                full_content += chunk
                # Emit raw content during streaming phase
                yield f"data: {json.dumps({'type': 'chunk_content', 'content': chunk})}\n\n"

        if had_error:
            return

        if not full_content:
            _fail_task(task_id, "No content generated")
            yield f"data: {json.dumps({'type': 'error', 'message': 'No content generated'})}\n\n"
            return

        full_content = finalize_single_note(full_content, task_folder)

        # Split into chunks
        chunks = _split_markdown_into_chunks(full_content)
        total_chunks = len(chunks)

        # Emit chunk events
        for chunk_info in chunks:
            idx = chunk_info["chunk_index"]
            yield f"data: {json.dumps({'type': 'chunk_start', 'chunk_index': idx, 'total_chunks': total_chunks, 'title': chunk_info['title']})}\n\n"
            yield f"data: {json.dumps({'type': 'chunk_content', 'chunk_index': idx, 'content': chunk_info['content']})}\n\n"
            progress = int(((idx + 1) / total_chunks) * 100)
            yield f"data: {json.dumps({'type': 'chunk_done', 'chunk_index': idx, 'progress': progress})}\n\n"

        result = yield from _save_note_and_complete(
            task_folder,
            task_id,
            username,
            full_content,
            base_version=base_version,
            language=language,
        )
        if result is None:
            return

        done: dict[str, Any] = {
            "type": "done",
            "task_id": task_id,
            "note_path": result.note_path,
            "final_content": result.final_content,
            "total_chunks": total_chunks,
        }
        if result.kept_current:
            done["kept_current"] = True
        yield f"data: {json.dumps(done)}\n\n"

    except GeneratorExit:
        _mark_task_failed_on_disconnect(task_id, "streaming v2 note generation")
    except Exception as e:
        yield _note_stream_failure(task_id, e, "note-stream-v2")


def generate_note_stream_sse(
    task_folder: str,
    model: str,
    language: str,
    max_tokens: int,
    provider: str,
    task_id: str,
    username: str,
    clerk_user_id: str | None = None,
    *,
    base_version: int,
) -> Generator[str, None, None]:
    """
    Internal generator for streaming note generation with SSE format.

    ``base_version`` is the note version when the task started; the generated
    note becomes the current body only when the note is still at that version,
    otherwise the user's body stays current and the generated draft joins
    version history with ``done.kept_current`` true.

    Yields SSE formatted data:
    - data: {"type": "content", "content": "..."}\n\n - content chunks
    - data: {"type": "progress", "progress": 50}\n\n - progress updates
    - data: {"type": "done", "task_id": "...", "note_path": "...", "final_content": "...", "kept_current": true}\n\n - completion
    - data: {"type": "error", "message": "..."}\n\n - errors
    """
    full_content = ""
    had_error = False

    try:
        provider = _resolve_stream_provider(provider, clerk_user_id, model)
        # Signal start
        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"

        # Stream the note content
        for chunk in _iter_with_heartbeat(
            generate_markdown_note_stream(
                task_folder=task_folder,
                model=model,
                language=language,
                max_tokens=max_tokens,
                provider=provider,
                clerk_user_id=clerk_user_id or "",
                task_id=task_id,
            )
        ):
            if chunk == ": ping\n\n":
                yield chunk
                continue
            if chunk == "[DONE]":
                break
            elif chunk.startswith("[ERROR]:"):
                error_msg = _fail_task(task_id, chunk[8:].strip())
                yield f"data: {json.dumps({'type': 'error', 'message': error_msg})}\n\n"
                had_error = True
                break
            elif chunk.startswith("[USAGE]:"):
                continue
            elif chunk.startswith("[FINAL]:"):
                full_content = chunk.removeprefix("[FINAL]:")
            else:
                full_content += chunk
                yield f"data: {json.dumps({'type': 'content', 'content': chunk})}\n\n"

        # Skip post-processing if we had an error
        if had_error:
            return

        # Post-process the content
        if full_content:
            full_content = finalize_single_note(full_content, task_folder)

            result = yield from _save_note_and_complete(
                task_folder,
                task_id,
                username,
                full_content,
                base_version=base_version,
                language=language,
            )
            if result is None:
                return

            # Signal completion with final content (for image reference conversion)
            done: dict[str, Any] = {
                "type": "done",
                "task_id": task_id,
                "note_path": result.note_path,
                "final_content": result.final_content,
            }
            if result.kept_current:
                done["kept_current"] = True
            yield f"data: {json.dumps(done)}\n\n"
        else:
            _fail_task(task_id, "No content generated")
            yield f"data: {json.dumps({'type': 'error', 'message': 'No content generated'})}\n\n"

    except GeneratorExit:
        _mark_task_failed_on_disconnect(task_id, "streaming note generation")
    except Exception as e:
        yield _note_stream_failure(task_id, e, "note-stream")


@dataclass(frozen=True)
class StreamSaveResult:
    """The note a completed generation leaves as current and what the ``done`` event reports."""

    note_path: str
    final_content: str
    kept_current: bool


def _save_note_and_complete(
    task_folder: str,
    task_id: str,
    username: str,
    content: str,
    *,
    base_version: int,
    language: str | None = None,
    outage_message: str | None = None,
    on_unsaved: Callable[[], None] | None = None,
    on_committed: Callable[[], None] | None = None,
) -> Generator[str, None, StreamSaveResult | None]:
    """Save the generated note from ``base_version`` and mark the task completed.

    ``generated_notes.save_generated_note`` makes the generated body current when the note is
    still at ``base_version``; when the user saved a different body meanwhile, their text stays
    current and the generated draft joins version history (``kept_current``). Returns ``None``
    after yielding an SSE error event when the task was cancelled, failed or deleted before the
    save, or when the save failed. The save is the commit point: an atomic task claim runs
    immediately before it, so a cancellation or deletion after it keeps the note, and the note
    sweep removes files for a permanent deletion. A database outage is retried for up to
    ``_SAVE_PATIENCE_SECONDS`` without holding the task lock; retries use ``base_version`` as
    ``resume_from_version`` to recognise a body an earlier attempt stored. ``on_committed`` runs
    once as soon as the save succeeds, whether the generated body became current or the user's
    body was kept; ``on_unsaved`` runs once when the note was not saved, before the task is
    marked failed, so a retry submitted right away finds the caller's rollback done. A disconnect
    after the save enqueues the finish and completion and keeps the note.
    """
    short_id = os.path.basename(task_folder)
    note_path = os.path.join(task_folder, "note.md")
    deadline = time.monotonic() + _SAVE_PATIENCE_SECONDS
    committed = False
    saved: generated_notes.GeneratedSave | None = None

    def mark_committed() -> None:
        nonlocal committed
        if committed:
            return
        committed = True
        if on_committed is not None:
            on_committed()

    def body_is_saved() -> bool:
        try:
            return note_store.note_body_already_saved(
                username,
                short_id,
                content,
                resume_from_version=base_version,
                file_name="note.md",
            )
        except Exception as error:
            logger.warning(
                "Could not check whether note %s was already saved: %s",
                note_path,
                error,
                exc_info=True,
            )
            return False

    def claim_replace() -> None:
        """Atomically reserve the replacement; a task closed before it keeps the previous note."""
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING):
            raise _SaveReplaceClosed

    def queue_save_finish() -> None:
        """Record the stored body; the note is already readable, so a failure here is reported only."""
        try:
            settle(
                partial(
                    note_store.finish_note_save,
                    username,
                    short_id,
                    content,
                    source="generate",
                    file_name="note.md",
                    resume_from_version=base_version,
                    language=language,
                ),
                f"finish note save {short_id}",
            )
        except Exception as error:
            capture_error(error, context="note-stream-save-finish")
            logger.error("Could not finish the save of %s", note_path, exc_info=True)

    def current_result() -> StreamSaveResult:
        if saved is not None and saved.kept_current:
            current = note_store.read_current_note(username, short_id)
            if current is None:
                raise RuntimeError(f"Current note body is missing for {short_id}")
            return StreamSaveResult(
                os.path.join(task_folder, current.file_name),
                current.content,
                True,
            )
        return StreamSaveResult(note_path, content, False)

    def mark_task_completed(result: StreamSaveResult) -> None:
        task_result: dict[str, Any] = {
            "message": (
                generated_notes.KEPT_CURRENT_MESSAGE if result.kept_current else "Note generated successfully"
            ),
            "note_path": result.note_path,
            "task_folder": task_folder,
            "format": "markdown",
            "char_count": len(result.final_content),
        }
        if result.kept_current:
            task_result["kept_current"] = True
        if language:
            task_result["language"] = language
        settle(
            lambda: task_manager.update_task_status(
                task_id, TaskStatus.COMPLETED, progress=100, result=task_result
            ),
            f"complete task {task_id}",
        )

    def attempt_save() -> tuple[bool, Exception | None]:
        """Run one save attempt under the task lock; returns ``(deleted, failure)``."""
        nonlocal saved
        deleted = False
        failure: Exception | None = None
        with _get_task_lock(username, short_id):
            try:
                if body_is_saved():
                    mark_committed()
                if _stream_task_was_deleted(task_id) and not committed:
                    deleted = True
                else:
                    saved = generated_notes.save_generated_note(
                        username,
                        short_id,
                        content,
                        base_version=base_version,
                        before_replace=claim_replace,
                        language=language,
                    )
            except Exception as exc:
                if isinstance(exc, _SaveReplaceClosed):
                    deleted = True
                else:
                    failure = exc
                    if not committed and body_is_saved():
                        mark_committed()
            else:
                if not deleted:
                    mark_committed()
                    logger.info(f"Streaming note saved to: {task_folder}")
        return deleted, failure

    while True:
        deleted, failure = attempt_save()
        if failure is None:
            break
        if not is_database_outage(failure):
            if committed:
                capture_error(failure, context="note-stream-save")
                logger.warning(
                    "Note %s reported an error after its body was written; keeping the new note: %s",
                    note_path,
                    failure,
                    exc_info=failure,
                )
                queue_save_finish()
                break
            logger.error(f"Failed to save streaming note to: {note_path}", exc_info=failure)
            if on_unsaved is not None:
                on_unsaved()
            _fail_task(task_id, "Failed to save note file")
            yield f"data: {json.dumps({'type': 'error', 'message': 'Failed to save note file'})}\n\n"
            return None
        if time.monotonic() >= deadline:
            if committed:
                queue_save_finish()
                break
            logger.error(
                f"Failed to save streaming note to: {note_path} during a database outage",
                exc_info=failure,
            )
            if on_unsaved is not None:
                on_unsaved()
            message = outage_message or "Failed to save note file"
            _fail_task(task_id, message)
            yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"
            return None
        logger.warning(
            "Database unavailable while saving streaming note %s; retrying",
            note_path,
        )
        try:
            yield ": ping\n\n"
        except GeneratorExit:
            if committed:
                queue_save_finish()
                try:
                    mark_task_completed(current_result())
                except Exception as error:
                    capture_error(error, context="note-stream-save-disconnect")
                    logger.error("Could not complete task %s after a disconnect", task_id, exc_info=True)
            raise
        time.sleep(min(outage.RETRY_SECONDS, max(0.0, deadline - time.monotonic())))

    if deleted:
        if on_unsaved is not None:
            on_unsaved()
        yield _TASK_CANCELLED_EVENT
        return None

    result = current_result()
    mark_task_completed(result)
    return result


def _stream_should_stop(task_id: str, cancelled: threading.Event) -> bool:
    return cancelled.is_set() or task_manager.should_stop(task_id)


def _threaded_items(
    run: Callable[[Callable[[dict], None]], object],
    cancelled: threading.Event,
    name: str,
) -> Generator[tuple[str, object], None, None]:
    """Run ``run(relay)`` in a worker thread; yield ``("event", dict)`` per relayed event, then ``("result", value)``.

    An exception from ``run`` is re-raised here. Once ``cancelled`` is set (client disconnect) the next
    relayed event raises ``GenerationCancelled``, which kills the running chapter agents and skips the rest.
    """
    items: queue.Queue = queue.Queue()

    def _relay(event: dict) -> None:
        if cancelled.is_set():
            raise GenerationCancelled("note stream closed")
        items.put(("event", event))

    def _worker() -> None:
        try:
            items.put(("result", run(_relay)))
        except BaseException as exc:
            items.put(("error", exc))

    threading.Thread(target=_worker, name=name, daemon=True).start()
    while True:
        kind, value = items.get()
        if kind == "error":
            raise value  # type: ignore[misc]
        yield kind, value
        if kind == "result":
            return


def _chaptered_pipeline_items(
    task_folder: str,
    model: str,
    language: str,
    clerk_user_id: str | None,
    provider: str,
    cancelled: threading.Event,
    outline: Outline | None = None,
    *,
    task_id: str,
    plan: OutlinePlan | None = None,
) -> Generator[tuple[str, object], None, None]:
    """The chaptered pipeline through ``_threaded_items``; the result is ``(markdown, manifest)``."""
    return _threaded_items(
        lambda relay: generate_chaptered_note(
            task_folder,
            model,
            language=language,
            lecture_name=get_lecture_name(task_folder),
            clerk_user_id=clerk_user_id or "",
            provider=provider,
            reuse=False,
            write_note=False,
            on_event=relay,
            outline=outline,
            should_stop=partial(_stream_should_stop, task_id, cancelled),
            task_id=task_id,
            plan=plan,
        ),
        cancelled,
        "chaptered-note",
    )


def _outline_plan_items(
    task_folder: str,
    model: str,
    language: str,
    clerk_user_id: str | None,
    provider: str,
    cancelled: threading.Event,
    *,
    task_id: str,
) -> Generator[tuple[str, object], None, None]:
    """``plan_outline`` through ``_threaded_items``; the result is an ``OutlinePlan``."""
    return _threaded_items(
        lambda _relay: plan_outline(
            task_folder,
            model,
            language=language,
            lecture_name=get_lecture_name(task_folder),
            clerk_user_id=clerk_user_id or "",
            provider=provider,
            reuse=False,
            should_stop=partial(_stream_should_stop, task_id, cancelled),
            task_id=task_id,
            resume=True,
        ),
        cancelled,
        "chaptered-outline",
    )


def generate_chaptered_note_stream_sse(
    task_folder: str,
    model: str,
    language: str,
    provider: str,
    task_id: str,
    username: str,
    clerk_user_id: str | None = None,
    review_outline: bool = False,
    outline: Outline | None = None,
    plan: OutlinePlan | None = None,
    chapter_model: str | None = None,
    chapter_provider: str | None = None,
    *,
    base_version: int,
) -> Generator[str, None, None]:
    """SSE generator for chaptered note generation (``chaptered.pipeline.generate_chaptered_note``).

    Events, in order: ``start``; ``outline``; per chapter ``chapter_text`` snapshots then ``chapter_done``
    (chapters interleave); ``stage`` ``merge``; ``stage`` ``repair``; ``done`` with ``final_content``.
    ``error`` ends the stream at any point. Heartbeat comments (``: ping``) keep idle connections open.
    The task progress moves through ``outline``, ``chapters`` (20 up to 85 by completed chapters) and
    ``finalizing`` (88 for merge, 94 for repair); progress writes tolerate a database outage.
    ``base_version`` is the note version when the task started; the generated note becomes the
    current body only when the note is still at that version, otherwise the user's body stays
    current and the generated draft joins version history with ``done.kept_current`` true.

    An external Agent source (``provider=agent:<id>``) produces the outline; the chapter stage runs
    on the Endpoint ``chapter_provider`` with ``chapter_model`` because chapter writing needs the tool
    loop. ``review_outline`` ends
    the stream right after the outline: ``start``, ``outline``, then ``outline_review`` (``task_id`` and
    the full ``outline``). The outline is saved under ``note_parts`` and the task persisted as
    ``awaiting_outline_review`` with the chapter provider/model; closing the connection leaves that wait
    in place. ``outline`` is a reviewed outline that replaces outline generation (resume);
    ``plan`` is an already-saved reviewed plan passed through without saving it again.
    """
    cancelled = threading.Event()
    paused = False
    needs_outline = review_outline or (plan is None and outline is None)
    chapter_total = 0
    chapters_done = 0

    def set_progress(progress: int | None, current_step: str) -> None:
        try:
            task_manager.update_task_status(
                task_id, TaskStatus.PROCESSING, progress=progress, current_step=current_step
            )
        except Exception as exc:
            if not is_database_outage(exc):
                raise
            logger.warning(
                "Could not update chaptered note progress for task %s: %s",
                task_id,
                exc,
            )

    def note_progress(event: dict) -> None:
        nonlocal chapter_total, chapters_done
        event_type = event.get("type")
        if event_type == "outline":
            chapter_total = len(event.get("chapters") or [])
            set_progress(20 if needs_outline else None, "chapters")
        elif event_type == "chapter_done":
            chapters_done += 1
            fraction = chapters_done / chapter_total if chapter_total else 1.0
            set_progress(min(85, 20 + int(fraction * 65)), "chapters")
        elif event_type == "stage":
            if event.get("stage") == "merge":
                set_progress(88, "finalizing")
            elif event.get("stage") == "repair":
                set_progress(94, "finalizing")

    def relay_items(items: Iterable[tuple[str, object]]) -> Generator[str, None, object]:
        """Forward events and heartbeats of a threaded run; returns its result."""
        outcome = None
        for item in _iter_with_heartbeat(items, heartbeat_interval=HEARTBEAT_INTERVAL_S):
            if item == ": ping\n\n":
                yield item  # type: ignore[misc]
                continue
            kind, value = item
            if kind == "event":
                note_progress(cast(dict, value))
                yield f"data: {json.dumps(value)}\n\n"
            else:
                outcome = value
        return outcome

    try:
        outline_provider = provider
        agent_outline = agent_provider_id(provider) is not None
        chapter_model_used = model
        if agent_outline:
            chapter_model_used = (chapter_model or "").strip()
            if not chapter_model_used:
                raise ValueError(
                    "External Agent Providers generate the outline only; pass chapter_model with a Pi model for the chapter stage."
                )
            chapter_provider_request = (chapter_provider or "").strip()
            if agent_provider_id(chapter_provider_request) is not None:
                resolve_endpoint_for_dispatch(
                    clerk_user_id or "",
                    chapter_provider_request,
                    chapter_model_used,
                    needs=Capability.TOOLS,
                )
            chapter_provider_used = _resolve_stream_provider(
                chapter_provider_request, clerk_user_id, chapter_model_used
            )
        else:
            chapter_provider_used = _resolve_stream_provider(provider, clerk_user_id, model)
        if needs_outline:
            set_progress(None, "outline")
        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"

        if review_outline:
            plan = cast(
                OutlinePlan,
                (
                    yield from relay_items(
                        _outline_plan_items(
                            task_folder,
                            model,
                            language,
                            clerk_user_id,
                            outline_provider,
                            cancelled,
                            task_id=task_id,
                        )
                    )
                ),
            )
            review_result: dict[str, object] = {"language": language, "provider": outline_provider}
            if agent_outline:
                review_result.update(
                    {"chapter_model": chapter_model_used, "chapter_provider": chapter_provider_used or ""}
                )
            # Another tab can submit as soon as the waiting task becomes visible.
            if plan.generation:
                pause_generation(task_folder, plan.generation)
            if not task_manager.update_task_status(
                task_id,
                TaskStatus.AWAITING_OUTLINE_REVIEW,
                progress=20,
                current_step="outline_review",
                result={"outline_review": review_result},
            ):
                yield _TASK_CANCELLED_EVENT
                return
            paused = True
            yield f"data: {json.dumps(outline_event(plan.outline))}\n\n"
            review = {
                "type": "outline_review",
                "task_id": task_id,
                "outline": plan.outline.model_dump(mode="json"),
                "fallback": plan.fallback.model_dump(mode="json") if plan.fallback else None,
            }
            yield f"data: {json.dumps(review)}\n\n"
            return

        chapter_outline = outline
        chapter_plan: OutlinePlan | None = plan
        if agent_outline:
            if chapter_plan is None:
                chapter_plan = cast(
                    OutlinePlan,
                    (
                        yield from relay_items(
                            _outline_plan_items(
                                task_folder,
                                model,
                                language,
                                clerk_user_id,
                                outline_provider,
                                cancelled,
                                task_id=task_id,
                            )
                        )
                    ),
                )
            chapter_outline = None

        outcome = yield from relay_items(
            _chaptered_pipeline_items(
                task_folder,
                chapter_model_used,
                language,
                clerk_user_id,
                chapter_provider_used,
                cancelled,
                chapter_outline,
                task_id=task_id,
                plan=chapter_plan,
            )
        )
        markdown, manifest = cast(tuple[str, RunManifest], outcome)

        def committed() -> None:
            if manifest:
                finish_generation(task_folder, manifest.generation, task_id)
            best_effort_record("pending.settle", partial(settle_outputs, task_folder), task_folder=task_folder)

        result = yield from _save_note_and_complete(
            task_folder,
            task_id,
            username,
            markdown,
            base_version=base_version,
            language=language,
            on_committed=committed,
        )
        if result is None:
            return
        done: dict[str, Any] = {
            "type": "done",
            "task_id": task_id,
            "note_path": result.note_path,
            "final_content": result.final_content,
        }
        if result.kept_current:
            done["kept_current"] = True
        yield f"data: {json.dumps(done)}\n\n"

    except (GeneratorExit, GenerationCancelled) as exc:
        if isinstance(exc, GenerationCancelled) and not cancelled.is_set():
            yield _TASK_CANCELLED_EVENT
            return
        cancelled.set()
        if not paused:
            _mark_task_failed_on_disconnect(task_id, "chaptered streaming note generation")
    except (AgentProviderError, BillingBlockedError) as e:
        logger.warning("Chaptered streaming note generation failed: %s", str(e)[:300])
        message = _fail_task(task_id, str(e))
        yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"
    except Exception as e:
        yield _note_stream_failure(task_id, e, "note-stream-chaptered")


def retry_outline_review_stream_sse(
    task_folder: str,
    *,
    model: str,
    language: str,
    provider: str,
    task_id: str,
    username: str,
    clerk_user_id: str | None = None,
    review_result: dict[str, Any] | None = None,
    cancelled: threading.Event | None = None,
) -> Generator[str, None, None]:
    """Retry model outline generation for a task waiting at ``awaiting_outline_review``.

    The task stays waiting while the model runs. A model-made outline is saved only after claiming the
    task from waiting to processing; the task returns to waiting before the new ``outline_review`` event.
    A second deterministic split is not saved and ends the stream with ``code="outline_fallback"``.
    """
    cancelled = cancelled or threading.Event()
    closed = False
    save_error: Exception | None = None

    def publish(plan: OutlinePlan) -> None:
        nonlocal closed, save_error
        if plan.fallback is not None or plan.reused:
            return
        if not task_manager.transition_task(
            task_id,
            TaskStatus.AWAITING_OUTLINE_REVIEW,
            TaskStatus.PROCESSING,
            progress=20,
            current_step="outline_review",
        ):
            closed = True
            return
        try:
            try:
                replace_outline_files(task_folder, plan)
            except Exception as exc:
                save_error = exc
        finally:
            task_manager.transition_task(
                task_id,
                TaskStatus.PROCESSING,
                TaskStatus.AWAITING_OUTLINE_REVIEW,
                progress=20,
                current_step="outline_review",
                model=model if save_error is None else None,
                result=review_result if save_error is None else None,
            )

    try:
        def run_plan(_relay: Callable[[dict], None]) -> OutlinePlan:
            return plan_outline(
                task_folder,
                model,
                language=language,
                lecture_name=get_lecture_name(task_folder),
                clerk_user_id=clerk_user_id or "",
                provider=provider,
                reuse=False,
                should_stop=partial(_stream_should_stop, task_id, cancelled),
                task_id=task_id,
                save=False,
                publish=publish,
            )

        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"
        outcome = None
        for item in _iter_with_heartbeat(
            _threaded_items(run_plan, cancelled, "outline-review-retry"),
            heartbeat_interval=HEARTBEAT_INTERVAL_S,
        ):
            if item == ": ping\n\n":
                yield item  # type: ignore[misc]
                continue
            _, outcome = item
        plan = cast(OutlinePlan, outcome)
        if plan.fallback is not None:
            message = "The model still could not produce a usable outline; the current outline is kept."
            yield f"data: {json.dumps({'type': 'error', 'message': message, 'code': 'outline_fallback'})}\n\n"
            return
        if closed:
            yield f"data: {json.dumps({'type': 'error', 'message': 'Task was already resumed, cancelled or deleted', 'code': 'task_closed'})}\n\n"
            return
        if save_error is not None:
            capture_error(save_error, context="outline-review-retry-save")
            logger.error("Failed to save retried outline", exc_info=save_error)
            yield f"data: {json.dumps({'type': 'error', 'message': 'Failed to save the new outline.'})}\n\n"
            return
        review = {
            "type": "outline_review",
            "task_id": task_id,
            "outline": plan.outline.model_dump(mode="json"),
            "fallback": None,
        }
        yield f"data: {json.dumps(review)}\n\n"
    except (GeneratorExit, GenerationCancelled) as exc:
        if isinstance(exc, GenerationCancelled) and not cancelled.is_set():
            yield _TASK_CANCELLED_EVENT
            return
        cancelled.set()
        logger.warning("Client disconnected during outline retry for task %s", task_id)
    except AgentProviderError as e:
        logger.warning("Outline retry failed: %s", str(e)[:300])
        yield f"data: {json.dumps({'type': 'error', 'message': str(e)})}\n\n"
    except Exception as e:
        public_error = _public_error_message(e, (GatewayError, BuiltinEndpointNotConfiguredError, AgentProviderError))
        if public_error is None:
            capture_error(e, context="outline-review-retry")
            logger.error("Outline retry failed", exc_info=True)
        else:
            logger.warning("Outline retry failed: %s", public_error[:300], exc_info=e)
        message = public_error or "Failed to generate the outline with the model."
        yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"


def regenerate_chapter_stream_sse(
    task_folder: str,
    outline: Outline,
    chapter: Chapter,
    model: str,
    language: str,
    provider: str,
    clerk_user_id: str,
    cancelled: threading.Event | None = None,
    *,
    task_id: str,
) -> Generator[str, None, None]:
    """Create a note step on first iteration and attribute the chapter rewrite to it.

    ``start`` identifies the task and chapter. Heartbeats keep the stream open between
    ``chapter_text`` snapshots, ``chapter_done`` and the final ``done`` with the section Markdown.
    Failures end with ``error``. Closing the stream or cancelling the task stops the rewrite.
    The editor owns the replacement in ``note.md``.
    """
    cancelled = cancelled or threading.Event()

    try:
        short_id = os.path.basename(task_folder)
        step = f"ch_{chapter.id:02d}"
        params = {"chapter_id": chapter.id, "model": model, "provider": provider, "language": language}
        task_manager.create_task(
            task_type=TaskType.NOTE_STEP,
            model=model,
            original_filename=f"Chapter rewrite {step} for {short_id}",
            clerk_user_id=clerk_user_id,
            short_id=short_id,
            task_id=task_id,
            result={"workflow": {"task_folder": short_id, "step": step, "input": params}},
        )
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=5, current_step="chapters"):
            raise GenerationCancelled("Chapter rewrite task closed")
        provider = _resolve_stream_provider(provider, clerk_user_id, model)
        start = {
            "type": "start",
            "task_id": task_id,
            "chapter_id": chapter.id,
            "title": chapter.title,
            "max_chars": chapter.max_chars,
        }
        yield f"data: {json.dumps(start)}\n\n"

        outcome = None
        for item in _iter_with_heartbeat(
            _threaded_items(
                lambda relay: regenerate_chapter(
                    task_folder,
                    outline,
                    chapter,
                    model,
                    language=language,
                    clerk_user_id=clerk_user_id,
                    task_id=task_id,
                    provider=provider,
                    on_event=relay,
                    should_cancel=partial(_stream_should_stop, task_id, cancelled),
                ),
                cancelled,
                "chapter-regenerate",
            ),
            heartbeat_interval=HEARTBEAT_INTERVAL_S,
        ):
            if item == ": ping\n\n":
                yield item  # type: ignore[misc]
                continue
            kind, value = item
            if kind == "event":
                yield f"data: {json.dumps(value)}\n\n"
            else:
                outcome = value
        regenerated = cast(RegeneratedChapter, outcome)
        settle(
            partial(
                task_manager.update_task_status, task_id, TaskStatus.COMPLETED, progress=100, current_step="completed"
            ),
            f"complete chapter rewrite {task_id}",
        )
    except (GeneratorExit, GenerationCancelled) as exc:
        if isinstance(exc, GeneratorExit):
            cancelled.set()
        try:
            settle(
                partial(task_manager.update_task_status, task_id, TaskStatus.CANCELLED),
                f"cancel chapter rewrite {task_id}",
            )
        except Exception:
            logger.error("Could not cancel chapter rewrite task %s", task_id, exc_info=True)
        if not cancelled.is_set():
            yield _TASK_CANCELLED_EVENT
        return
    except ChapterRegenerationFailed as e:
        logger.warning("Chapter %s regeneration failed: %s", chapter.id, str(e)[:300])
        message = _public_error_message(e) or (
            "Chapter regeneration failed; the chapter was left unchanged. Please try again."
        )
    except BillingBlockedError as e:
        logger.warning("Chapter %s regeneration refused: %s", chapter.id, e.message)
        message = e.message
    except Exception as e:
        public_error = _public_error_message(e)
        if not public_error:
            capture_error(e, context="chapter-regenerate")
        logger.error(
            "Chapter regeneration failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "chapter_regenerate",
                "event_outcome": "failure",
            },
        )
        message = public_error or "An internal error occurred while regenerating the chapter"
    else:
        done = {"type": "done", "chapter_id": chapter.id, "title": chapter.title, "markdown": regenerated.markdown}
        yield f"data: {json.dumps(done)}\n\n"
        return

    message = _fail_task(task_id, message)
    yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"


def _context_with_task_transcription(
    context: RegenerationContext, task_id: str
) -> RegenerationContext:
    """Apply the transcription choice persisted on this regeneration task."""
    try:
        task = task_manager.get_task(task_id)
    except Exception:
        return context
    result = task.result if task is not None and isinstance(task.result, dict) else {}
    regenerate = result.get("regenerate")
    if not isinstance(regenerate, dict):
        return context
    selection = TranscriptionSelection.from_dict(regenerate.get("transcription"))
    return replace(
        context,
        recording=replace(
            context.recording,
            spec=context.recording.spec.model_copy(update={"transcription": selection}),
        ),
    )


def generate_stepwise_note_stream_sse(
    task_folder: str,
    context: RegenerationContext,
    plan: RegeneratePlan,
    model: str,
    language: str | None,
    provider: str,
    task_id: str,
    username: str,
    clerk_user_id: str | None = None,
    on_done: Callable[[], None] | None = None,
    cancelled: threading.Event | None = None,
    *,
    base_version: int,
) -> Generator[str, None, None]:
    """SSE generator for ``stepwise.run_stepwise_regeneration``.

    Events: ``start``; per catalog step ``step_start`` / ``step_progress`` / ``step_done``
    (``status`` is ``kept``, ``done`` or ``skipped``), plus the existing ``outline``,
    ``chapter_text``, ``chapter_done``, ``stage`` and ``content`` events for the steps that
    ran; ``done`` with ``final_content`` and ``updated``; ``error`` with ``step_id`` and
    ``step_title`` when a step fails. ``note.md`` is saved only after every selected step
    succeeds; when the user edited the note since ``base_version``, their body stays current
    and the generated draft joins version history with ``done.kept_current`` true. A
    source-only run keeps the existing note and still completes the task. ``on_done`` runs
    once just before the ``done`` event of a completed run.
    """
    cancelled = cancelled or threading.Event()
    worker_started = threading.Event()
    worker_finished = threading.Event()
    disconnect_marked = False
    disconnect_done = threading.Event()
    disconnect_lock = threading.Lock()
    failure_reported = False
    result_lock = threading.Lock()
    pending_result: StepwiseResult | None = None
    stream_closed = False
    settled = False
    effective_language = language or context.catalog.language
    total = max(1, len(context.catalog.steps))
    done_steps = 0
    last_progress = -1

    def mark_disconnected() -> None:
        nonlocal disconnect_marked
        with disconnect_lock:
            if disconnect_marked:
                return
            disconnect_marked = True
        try:
            _mark_task_failed_on_disconnect(task_id, "stepwise regeneration")
        finally:
            disconnect_done.set()

    def rollback_result(result: StepwiseResult) -> None:
        if result.rollback is None:
            return
        try:
            result.rollback()
        except Exception as rollback_error:
            capture_error(rollback_error, context="note-regenerate-stepwise-rollback")
            logger.error(
                "Failed to roll back stepwise regeneration for task %s",
                task_id,
                exc_info=True,
            )

    def close_stream() -> None:
        """Stop accepting a worker result and roll back one already produced."""
        nonlocal pending_result, stream_closed
        with result_lock:
            stream_closed = True
            pending = pending_result
            pending_result = None
        if pending is not None:
            rollback_result(pending)

    def run_worker(relay: Callable[[dict], None]) -> StepwiseResult:
        nonlocal pending_result
        worker_started.set()
        try:
            result = run_stepwise_regeneration(
                _context_with_task_transcription(context, task_id),
                plan,
                model=model,
                language=effective_language,
                provider=provider,
                username=username,
                clerk_user_id=clerk_user_id,
                task_id=task_id,
                on_event=relay,
                should_stop=partial(_stream_should_stop, task_id, cancelled),
            )
            with result_lock:
                closed = stream_closed
                if not closed:
                    pending_result = result
            if closed:
                rollback_result(result)
                raise GenerationCancelled("regeneration stream closed")
            return result
        finally:
            if cancelled.is_set() and not failure_reported:
                mark_disconnected()
            worker_finished.set()

    def set_progress(progress: int | float) -> None:
        nonlocal last_progress
        pct = max(1, min(99, int(progress)))
        if pct == last_progress:
            return
        last_progress = pct
        try:
            task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=pct)
        except Exception as exc:
            if not is_database_outage(exc):
                raise
            logger.warning(
                "Could not update stepwise regeneration progress for task %s: %s",
                task_id,
                exc,
            )

    try:
        yield f"data: {json.dumps({'type': 'start', 'task_id': task_id})}\n\n"
        outcome = None
        for item in _iter_with_heartbeat(
            _threaded_items(
                run_worker,
                cancelled,
                "stepwise-regenerate",
            ),
            heartbeat_interval=HEARTBEAT_INTERVAL_S,
        ):
            if item == ": ping\n\n":
                yield item  # type: ignore[misc]
                continue
            kind, value = item
            if kind != "event":
                outcome = value
                continue
            event = cast(dict, value)
            event_type = event.get("type")
            if event_type == "step_start":
                set_progress(5 + done_steps / total * 90)
                set_progress(5 + (done_steps + 0.01) / total * 90)
            elif event_type == "step_progress":
                pct = float(event.get("progress") or 0)
                set_progress(5 + (done_steps + pct / 100) / total * 90)
            elif event_type == "step_done":
                done_steps += 1
                set_progress(5 + done_steps / total * 90)
            yield f"data: {json.dumps(event)}\n\n"

        if cancelled.is_set():
            raise GenerationCancelled("regeneration stream closed")
        result = cast(StepwiseResult, outcome)
        with result_lock:
            stream_closed = True
            pending_result = None

        def discard_unsaved() -> None:
            nonlocal settled
            settled = True
            rollback_result(result)

        def commit_saved() -> None:
            nonlocal settled
            settled = True
            if result.commit is not None:
                result.commit()

        try:
            if result.updated and result.markdown is not None:
                save_result = yield from _save_note_and_complete(
                    task_folder,
                    task_id,
                    username,
                    result.markdown,
                    base_version=base_version,
                    language=effective_language,
                    outage_message=_STEPWISE_DATABASE_OUTAGE_MESSAGE,
                    on_unsaved=discard_unsaved,
                    on_committed=commit_saved,
                )
                if save_result is None:
                    return
                note_path = save_result.note_path
                final_content = save_result.final_content
                kept_current = save_result.kept_current
            else:
                short_id = os.path.basename(task_folder)
                note_path = os.path.join(task_folder, _find_note_md_file(username, short_id))
                final_content = UniversalFileHandler.read_file(note_path) or ""
                kept_current = False
                completion_result = {
                    "message": "Selected steps regenerated; the note was kept",
                    "note_path": note_path,
                    "task_folder": task_folder,
                    "format": "markdown",
                    "char_count": len(final_content),
                    "language": effective_language,
                }
                settle(
                    lambda: task_manager.update_task_status(
                        task_id,
                        TaskStatus.COMPLETED,
                        progress=100,
                        result=completion_result,
                    ),
                    f"complete task {task_id}",
                )
                if result.commit is not None:
                    result.commit()
                settled = True
        except BaseException:
            if not settled:
                rollback_result(result)
            raise
        if on_done is not None:
            try:
                on_done()
            except Exception:
                logger.warning("Stepwise regeneration done hook failed", exc_info=True)
        done: dict[str, Any] = {
            "type": "done",
            "task_id": task_id,
            "note_path": note_path,
            "final_content": final_content,
            "updated": result.updated,
        }
        if kept_current:
            done["kept_current"] = True
        yield f"data: {json.dumps(done)}\n\n"

    except GenerationCancelled:
        close_stream()
        if cancelled.is_set():
            mark_disconnected()
        else:
            yield _TASK_CANCELLED_EVENT
    except GeneratorExit:
        cancelled.set()
        close_stream()
        if not settled and worker_started.is_set() and not worker_finished.is_set():
            worker_finished.wait(_STEPWISE_CANCEL_WAIT_SECONDS)
        if not settled:
            mark_disconnected()
            disconnect_done.wait()
    except StepFailed as exc:
        close_stream()
        outage_failure = is_database_outage(exc)
        # A configuration error is translated as a whole; every other failure names its step.
        config_error = _public_error_message(exc, (BuiltinEndpointNotConfiguredError, EndpointNotConfiguredError))
        logger.warning("Stepwise regeneration failed at %s: %s", exc.step_id, exc.message[:300])
        if outage_failure:
            message = _STEPWISE_DATABASE_OUTAGE_MESSAGE
        else:
            message = config_error or f"Regeneration failed at '{exc.step_title}': {exc.message}"
        _fail_task(task_id, message)
        yield f"data: {json.dumps({'type': 'error', 'message': message, 'step_id': exc.step_id, 'step_title': exc.step_title})}\n\n"
    except Exception as e:
        failure_reported = True
        cancelled.set()
        close_stream()
        outage_failure = is_database_outage(e)
        public_error = _public_error_message(e)
        if not public_error:
            capture_error(e, context="note-regenerate-stepwise")
        logger.error(
            "Stepwise regeneration failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "note_regenerate_stepwise",
                "event_outcome": "failure",
            },
        )
        if outage_failure:
            message = _STEPWISE_DATABASE_OUTAGE_MESSAGE
            _fail_task(task_id, message)
        else:
            message = public_error or 'An internal error occurred during regeneration'
            _fail_task(task_id, public_error or str(e))
        yield f"data: {json.dumps({'type': 'error', 'message': message})}\n\n"
