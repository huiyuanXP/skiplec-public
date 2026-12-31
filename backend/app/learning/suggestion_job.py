"""The `term_extraction` job: propose knowledge points from a note and link encyclopedia entries.

Every model call goes through the learning model call with purpose `knowledge_suggestion` and the
task id, so the gateway records usage under the task. Each chunk's paid reply is saved on the note
scan before it settles, so a redelivery after a killed worker reuses it without paying again.
Step one settles suggestions and exposes them through the note's highlights; step two checks
encyclopedia entries and links the accepted ones.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from itertools import batched
from typing import Any
from uuid import uuid4

from app.auth.dependencies import CurrentUser, account_role
from app.core.errors import capture_error
from app.document_parsing.helpers import get_username_by_clerk_id
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.billing import observe_usage
from app.gateway.errors import GatewayError
from app.kernel.note_source import NoteText
from app.learning import encyclopedia, knowledge_backend
from app.learning.model_call import ModelChoice, ModelReplyError, call_model
from app.learning.point_names import merge_aliases
from app.learning.source_match import TermSpec, find_terms, normalize_key
from app.learning.suggestion_store import SuggestionStore, suggestion_lock
from app.learning.suggestion_tasks import (
    expire_lost,
    failure_count,
    pending_mapping,
    read_markdown_note,
)
from app.learning.suggestions import (
    DefinitionSource,
    EntryLink,
    NoteScan,
    PassageMeanings,
    Suggestion,
    SuggestionState,
)
from app.learning.term_extraction import (
    Block,
    Candidate,
    Chunk,
    Existing,
    ReplyFormatError,
    abbreviation_full_name_owner,
    abbreviation_owners,
    abbreviation_question_key,
    abbreviation_specs,
    build_check_messages,
    build_messages,
    candidates,
    heading_paths,
    is_chinese,
    new_chunks,
    parse_check,
    parse_reply,
    resolve,
    saved_chunk,
    split_blocks,
)
from app.notes.trash_store import get_trash_store
from app.persistence import outage
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError

logger = get_logger(__name__)

PURPOSE = "knowledge_suggestion"
PAID_REPLIES_KEY = "paid_replies"
MAX_ATTEMPTS = 2
MAX_OUTPUT_TOKENS = 8_000
MAX_CHECK_OUTPUT_TOKENS = 6_000
CHECK_BATCH_SIZE = 40


class _Stopped(Exception):
    """The task left PROCESSING (for example it was cancelled) while the worker ran."""


class _NoteMissing(Exception):
    """The note disappeared before the worker read it."""


class _Failed(Exception):
    def __init__(self, message: str, result: dict[str, Any]) -> None:
        super().__init__(message)
        self.message = message
        self.result = result


class _SegmentError(RuntimeError):
    def __init__(self, message: str, *, log_safe: str | None = None, paid: bool = False) -> None:
        super().__init__(message)
        self.log_safe = log_safe or message
        self.paid = paid


def _load_existing(user: str) -> list[Existing]:
    store = knowledge_backend.get_knowledge_store()
    suggestion_store = knowledge_backend.get_suggestion_store()
    points = store.list_points(user)
    live_terms = {normalize_key(point.term) for point in points}
    existing = [
        Existing(point.id, point.term, point.aliases, waiting=False, blocked=False, definition=point.definition)
        for point in points
    ]
    for item in suggestion_store.list_suggestions(user):
        if item.state is SuggestionState.SUGGESTED:
            existing.append(
                Existing(
                    item.id, item.term, item.aliases, waiting=True, blocked=False, definition=item.definition
                )
            )
        elif item.term_key in live_terms:
            continue
        else:
            existing.append(
                Existing(
                    item.id, item.term, item.aliases, waiting=False, blocked=True, definition=item.definition
                )
            )
    for trashed in get_trash_store().list_items(user):
        if trashed.kind == "knowledge_point" and trashed.name:
            existing.append(
                Existing(f"trash:{trashed.id}", trashed.name, (), waiting=False, blocked=True, definition="")
            )
    return existing


def _question_map(text: str, existing: list[Existing]) -> dict[str, str]:
    eligible = [item for item in existing if not item.blocked and item.definition.strip()]
    owners = abbreviation_owners(eligible)
    if not owners:
        return {}
    present = {hit.key for hit in find_terms(text, abbreviation_specs(eligible))}
    questions: dict[str, str] = {}
    for key in sorted(present):
        entries = owners.get(key, ())
        if not entries:
            continue
        if len(entries) > 1 and abbreviation_full_name_owner(text, entries) is not None:
            continue
        if len(entries) == 1:
            owner, spelling = entries[0]
            questions[spelling] = owner.definition.strip()
        else:
            for owner, spelling in entries:
                questions[abbreviation_question_key(spelling, owner)] = owner.definition.strip()
    return questions


def _check_running(task_id: str) -> None:
    """Stop before another model call when the task is no longer processing."""
    if task_manager.should_stop(task_id) or not task_manager.update_task_status(task_id, TaskStatus.PROCESSING):
        raise _Stopped()


def _ask_segment(
    choice: ModelChoice, chunk_text: str, questions: Mapping[str, str], task_id: str
) -> tuple[str, dict[str, Any]]:
    chunk = Chunk((), chunk_text)
    messages = build_messages(chunk, questions)
    attempt_messages = messages
    rejection: str | None = None
    paid = False
    for _ in range(MAX_ATTEMPTS):
        with observe_usage() as usage:
            try:
                _check_running(task_id)
                reply = call_model(
                    choice,
                    attempt_messages,
                    purpose=PURPOSE,
                    max_tokens=MAX_OUTPUT_TOKENS,
                    task_id=task_id,
                )
            except _Stopped:
                raise
            except ModelReplyError as exc:
                paid = paid or usage.metered
                rejection = str(exc)
                attempt_messages = [
                    *messages,
                    {
                        "role": "user",
                        "content": f"That reply was rejected: {exc}. Answer again with one JSON object only.",
                    },
                ]
                continue
            except Exception as exc:
                paid = paid or usage.metered
                detail = f": {exc.message}" if isinstance(exc, GatewayError) else ""
                raise _SegmentError(
                    f"The model call failed{detail}", log_safe="model_call_failed", paid=paid
                ) from exc
            try:
                parsed = parse_reply(reply)
            except ReplyFormatError as exc:
                paid = paid or usage.metered
                rejection = str(exc)
                attempt_messages = [
                    *messages,
                    {"role": "assistant", "content": reply[:2000] or "(empty)"},
                    {
                        "role": "user",
                        "content": f"That reply was rejected: {exc}. Answer again with one JSON object only.",
                    },
                ]
                continue
            return reply, parsed
    raise _SegmentError(
        rejection or "The model returned an unusable reply", log_safe="invalid_reply", paid=paid
    )


def _save_segment_reply(store: SuggestionStore, user: str, note_id: str, key: str, reply: str) -> None:
    scan = store.scan(user, note_id)
    pending = pending_mapping(scan.pending if scan else None)
    segments = pending.get("segments")
    segments = dict(segments) if isinstance(segments, Mapping) else {}
    segments[key] = {"reply": reply}
    pending["segments"] = segments
    store.save_pending(user, note_id, pending)


def _keep_reply(
    task_id: str,
    store: SuggestionStore,
    user: str,
    note_id: str,
    key: str,
    reply: str,
    unsaved: dict[str, str],
) -> None:
    try:
        saved = outage.settle(
            lambda: _save_segment_reply(store, user, note_id, key, reply),
            "keep a paid suggestion reply",
        )
    except Exception:
        saved = False
    if saved:
        return
    logger.warning(
        "A paid reply could not be saved for task %s",
        task_id,
        extra={
            "event_domain": "learning",
            "event_action": "term_extraction_save",
            "event_outcome": "failure",
        },
    )
    unsaved[key] = reply
    try:
        running = task_manager.update_task_status(
            task_id,
            TaskStatus.PROCESSING,
            result={PAID_REPLIES_KEY: dict(unsaved)},
        )
    except Exception:
        # The write is queued; the retry records the reply once the database returns.
        logger.warning(
            "Paid replies could not be recorded on task %s",
            task_id,
            extra={
                "event_domain": "learning",
                "event_action": "term_extraction_save",
                "event_outcome": "failure",
            },
        )
        return
    if not running:
        raise _Stopped()


def _chunk_key(chunk: Any) -> str:
    return ",".join(chunk.digests)


def _stored_paid_replies(clerk_user_id: str, note_id: str) -> dict[str, str]:
    replies: dict[str, str] = {}
    for task in task_manager.get_active_tasks(clerk_user_id).values():
        if task.type is not TaskType.TERM_EXTRACTION:
            continue
        result = task.result or {}
        workflow = result.get("workflow") or {}
        if workflow.get("note_id") != note_id:
            continue
        stored = result.get(PAID_REPLIES_KEY)
        if not isinstance(stored, Mapping):
            continue
        for key, reply in stored.items():
            if isinstance(key, str) and isinstance(reply, str):
                replies[key] = reply
    return replies


def _build_suggestions(
    user: str,
    note_id: str,
    resolution_new: list[Candidate],
    existing: list[Existing],
    resolution_aliases: Mapping[str, tuple[str, ...]],
) -> tuple[list[Suggestion], list[str], dict[str, tuple[str, ...]], dict[str, tuple[str, ...]]]:
    now = datetime.now(UTC)
    suggestions: list[Suggestion] = []
    ids: list[str] = []
    for candidate in resolution_new:
        suggestion_id = str(uuid4())
        ids.append(suggestion_id)
        suggestions.append(
            Suggestion(
                id=suggestion_id,
                clerk_user_id=user,
                term=candidate.term,
                term_key=normalize_key(candidate.term),
                kind=candidate.kind,
                definition=candidate.definition,
                aliases=merge_aliases(candidate.term, candidate.names),
                source_url=None,
                definition_source=DefinitionSource.NOTE,
                source_task_id=note_id,
                state=SuggestionState.SUGGESTED,
                created_at=now,
                updated_at=now,
            )
        )
    by_key = {item.key: item for item in existing}
    point_aliases: dict[str, tuple[str, ...]] = {}
    suggestion_aliases: dict[str, tuple[str, ...]] = {}
    for key, names in resolution_aliases.items():
        target = by_key.get(key)
        if target is not None and target.waiting:
            suggestion_aliases[key] = names
        else:
            point_aliases[key] = names
    return suggestions, ids, point_aliases, suggestion_aliases


def _settle_chunk(
    user: str,
    note_id: str,
    chunk: Any,
    parsed: Mapping[str, Any],
    store: SuggestionStore,
    blocks: Sequence[Block],
) -> tuple[list[tuple[Suggestion, str]], int]:
    existing = _load_existing(user)
    chinese = is_chinese(chunk.text)
    raw_points = parsed.get("points") or []
    valid = candidates(parsed, chunk.text, chinese=chinese)
    answers = parsed.get("abbreviations") or {}
    resolution = resolve(valid, existing, abbreviations=answers if isinstance(answers, Mapping) else {})
    suggestions, ids, point_aliases, suggestion_aliases = _build_suggestions(
        user, note_id, resolution.new, existing, resolution.aliases
    )
    meanings: dict[str, str] = {}
    for key, value in resolution.meanings.items():
        if isinstance(value, str):
            meanings[key] = value
        elif 0 <= value < len(ids):
            meanings[key] = ids[value]
    specs = [TermSpec(key, key) for key in meanings]
    index_by_digest: dict[str, int] = {}
    for position, block in enumerate(blocks):
        index_by_digest.setdefault(block.digest, position)
    paths = heading_paths(blocks)
    chunk_indices = [index_by_digest[digest] for digest in chunk.digests if digest in index_by_digest]

    def present_keys(text: str) -> set[str]:
        return {hit.key for hit in find_terms(text, specs)} if specs else set()

    segment_meanings: dict[str, PassageMeanings] = {}
    for digest in chunk.digests:
        index = index_by_digest.get(digest)
        if index is None:
            segment_meanings[digest] = {}
            continue
        block = blocks[index]
        if block.level:
            if any(blocks[other].level == 0 and index in paths[other] for other in chunk_indices):
                segment_meanings[digest] = {}
                continue
            heading_values = {
                key: meanings[key] for key in meanings if key in present_keys(block.text)
            }
            segment_meanings[digest] = {"headings": heading_values} if heading_values else {}
            continue
        own_keys = present_keys(block.text)
        # A heading's meaning belongs to the body below it, so editing or restoring the body moves it.
        heading_keys = {
            key for parent in paths[index] for key in present_keys(blocks[parent].text)
        } - own_keys
        own_values = {key: meanings[key] for key in meanings if key in own_keys}
        heading_values = {key: meanings[key] for key in meanings if key in heading_keys}
        passage: PassageMeanings = {}
        if own_values:
            passage["text"] = own_values
        if heading_values:
            passage["headings"] = heading_values
        segment_meanings[digest] = passage
    store.settle(
        user,
        note_id,
        seen=segment_meanings,
        order=[block.digest for block in blocks],
        suggestions=suggestions,
        point_aliases=point_aliases,
        suggestion_aliases=suggestion_aliases,
    )
    dropped = len(raw_points) - len(valid) + resolution.dropped
    created = [
        (suggestion, candidate.title)
        for suggestion, candidate in zip(suggestions, resolution.new, strict=True)
    ]
    return created, max(0, dropped)


def _record_failure(user: str, note_id: str, previous: int) -> None:
    store = knowledge_backend.get_suggestion_store()
    scan = store.scan(user, note_id)
    pending = pending_mapping(scan.pending if scan else None)
    pending["failures"] = previous + 1
    store.save_pending(user, note_id, pending)


def _link_encyclopedia(
    choice: ModelChoice,
    note: NoteText,
    new_suggestions: list[tuple[Suggestion, str]],
    task_id: str,
) -> int:
    titles = [title for _, title in new_suggestions if title]
    if not titles:
        return 0
    _check_running(task_id)
    store = knowledge_backend.get_suggestion_store()
    try:
        entries = encyclopedia.lookup(titles, chinese=is_chinese(note.text), store=store)
    except Exception:
        logger.warning(
            "Encyclopedia lookup failed for term extraction task %s",
            task_id,
            extra={"event_domain": "learning", "event_action": "term_extraction_link", "event_outcome": "failure"},
        )
        return 0
    matches = ((suggestion, entries[title]) for suggestion, title in new_suggestions if title in entries)
    linked = 0
    for batch in batched(matches, CHECK_BATCH_SIZE):
        _check_running(task_id)
        items = [
            {
                "id": index,
                "term": suggestion.term,
                "meaning": suggestion.definition,
                # The Chinese sentence shown to the user can cover another sense than the English one.
                "entry": "\n".join(dict.fromkeys(filter(None, (entry.title, entry.summary, entry.definition)))),
            }
            for index, (suggestion, entry) in enumerate(batch, 1)
        ]
        try:
            reply = call_model(
                choice,
                build_check_messages(items),
                purpose=PURPOSE,
                max_tokens=MAX_CHECK_OUTPUT_TOKENS,
                task_id=task_id,
            )
            same = parse_check(reply, range(1, len(batch) + 1))
        except Exception:
            logger.warning(
                "Encyclopedia check failed for term extraction task %s",
                task_id,
                extra={"event_domain": "learning", "event_action": "term_extraction_check", "event_outcome": "failure"},
            )
            continue
        _check_running(task_id)
        links = []
        for index, (suggestion, entry) in enumerate(batch, 1):
            if index not in same:
                continue
            current = store.get(choice.clerk_user_id, suggestion.id)
            if (
                current
                and current.state is SuggestionState.SUGGESTED
                and current.definition_source is DefinitionSource.NOTE
            ):
                links.append(EntryLink(suggestion.id, entry.url, entry.definition))
        store.link_entries(choice.clerk_user_id, links)
        linked += len(links)
    return linked


def _extract(
    task_id: str,
    user: CurrentUser,
    note_id: str,
    *,
    model: str,
    provider: str,
    progress: Any,
) -> dict[str, Any]:
    progress("reading", 5)
    note = read_markdown_note(user, note_id)
    if note is None:
        raise _NoteMissing()
    store = knowledge_backend.get_suggestion_store()
    scan = store.scan(user.clerk_user_id, note_id) or NoteScan()
    initial_failures = failure_count(scan.pending)
    pending = pending_mapping(scan.pending)
    blocks = split_blocks(note.text)
    choice = ModelChoice(user.clerk_user_id, provider, model)
    new_suggestions: list[tuple[Suggestion, str]] = []
    dropped = 0
    failures: list[str] = []
    paid_failure = False

    def settle(chunk: Chunk, parsed: Mapping[str, Any]) -> None:
        nonlocal dropped
        # Two notes may introduce the same term. Resolve and insert under the same user lock.
        with suggestion_lock(user.clerk_user_id):
            created, chunk_dropped = _settle_chunk(
                user.clerk_user_id, note_id, chunk, parsed, store, blocks
            )
        new_suggestions.extend(created)
        dropped += chunk_dropped

    seen = set(scan.seen)
    paid_replies = _stored_paid_replies(user.clerk_user_id, note_id)
    stored_segments = pending.get("segments")
    if isinstance(stored_segments, Mapping):
        for key, stored in stored_segments.items():
            reply = stored.get("reply") if isinstance(stored, Mapping) else stored
            if isinstance(key, str) and isinstance(reply, str):
                paid_replies[key] = reply
    for key, reply in paid_replies.items():
        chunk = saved_chunk(blocks, key.split(","), seen)
        if chunk is None or not chunk.digests:
            continue
        try:
            parsed = parse_reply(reply)
        except ReplyFormatError:
            continue
        if task_manager.should_stop(task_id):
            raise _Stopped()
        settle(chunk, parsed)
        seen.update(chunk.digests)

    chunks = new_chunks(blocks, seen)
    if not chunks and pending:
        store.save_pending(user.clerk_user_id, note_id, {})
    unsaved_replies: dict[str, str] = {}
    total_chunks = len(chunks)
    for index, chunk in enumerate(chunks):
        if task_manager.should_stop(task_id):
            raise _Stopped()
        progress("extracting", min(55, 10 + int(45 * index / max(1, total_chunks))))
        key = _chunk_key(chunk)
        questions = _question_map(chunk.text, _load_existing(user.clerk_user_id))
        current = store.scan(user.clerk_user_id, note_id)
        # Confirm the scan table is writable before paying for a reply that could not be kept.
        store.save_pending(
            user.clerk_user_id, note_id, pending_mapping(current.pending if current else None)
        )
        try:
            reply, parsed = _ask_segment(choice, chunk.text, questions, task_id)
        except _SegmentError as exc:
            logger.warning(
                "A note passage could not be extracted for task %s: %s",
                task_id,
                exc.log_safe,
                extra={"event_domain": "learning", "event_action": "term_extraction_segment", "event_outcome": "failure"},
            )
            failures.append(str(exc))
            paid_failure = paid_failure or exc.paid
            continue
        _keep_reply(
            task_id, store, user.clerk_user_id, note_id, key, reply, unsaved_replies
        )
        if task_manager.should_stop(task_id):
            raise _Stopped()
        settle(chunk, parsed)
    progress("linking", 60)
    linked = _link_encyclopedia(choice, note, new_suggestions, task_id)
    result: dict[str, Any] = {"suggested": len(new_suggestions), "linked": linked, "dropped": dropped}
    if unsaved_replies:
        result[PAID_REPLIES_KEY] = None
    if failures:
        # The count pauses paid retries; a call the gateway or upstream refused costs nothing.
        if paid_failure:
            _record_failure(user.clerk_user_id, note_id, initial_failures)
        reasons = list(dict.fromkeys(failures))
        raise _Failed(
            "Term extraction failed for some passages: " + "; ".join(reasons)[:900],
            result,
        )
    if not task_manager.transition_task(
        task_id,
        TaskStatus.PROCESSING,
        TaskStatus.COMPLETED,
        progress=100,
        current_step="completed",
        result=result,
    ):
        raise _Stopped()
    return result


def run_term_extraction(task_id: str) -> None:
    task = task_manager.get_task(task_id)
    if not task or task.type != TaskType.TERM_EXTRACTION:
        raise RuntimeError(f"Task {task_id} is not a term extraction task")
    if task.status is TaskStatus.PENDING:
        task = expire_lost(task)
    if task.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED, TaskStatus.TIMED_OUT):
        return
    workflow = (task.result or {}).get("workflow") or {}
    note_id = workflow.get("note_id")
    username = get_username_by_clerk_id(task.clerk_user_id)
    if not username or not isinstance(note_id, str) or not note_id:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Task owner or note not found")
        return
    user = CurrentUser(
        clerk_user_id=task.clerk_user_id,
        username=username,
        role=account_role(task.clerk_user_id),
    )

    def progress(step: str, pct: int) -> None:
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=pct, current_step=step):
            raise _Stopped()

    try:
        progress("starting", 1)
        result = _extract(
            task_id,
            user,
            note_id,
            model=workflow.get("model") or task.model,
            provider=workflow.get("provider", ""),
            progress=progress,
        )
    except _Stopped:
        logger.info("Term extraction task %s stopped: it is no longer running", task_id)
        return
    except _Failed as exc:
        task_manager.update_task_status(
            task_id, TaskStatus.FAILED, error_message=exc.message[:1000], result=exc.result
        )
        logger.warning(
            "Term extraction task %s failed",
            task_id,
            extra={"event_domain": "learning", "event_action": "term_extraction", "event_outcome": "failure"},
        )
        return
    except _NoteMissing:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Note not found")
        return
    except StorageReadError:
        task_manager.update_task_status(
            task_id, TaskStatus.FAILED, error_message="Your note could not be read right now"
        )
        logger.warning(
            "Term extraction could not read the note for task %s",
            task_id,
            extra={"event_domain": "learning", "event_action": "term_extraction", "event_outcome": "failure"},
        )
        return
    except Exception as exc:
        capture_error(exc, context="term-extraction")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Term extraction failed")
        logger.error(
            "Term extraction task %s failed unexpectedly (%s)",
            task_id,
            type(exc).__name__,
            extra={"event_domain": "learning", "event_action": "term_extraction", "event_outcome": "failure"},
        )
        return
    logger.info(
        "Term extraction finished",
        extra={
            "event_domain": "learning",
            "event_action": "term_extraction",
            "event_outcome": "success",
            "fields": result,
        },
    )
