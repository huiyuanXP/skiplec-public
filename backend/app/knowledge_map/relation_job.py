"""The `relation_extraction` job: ask a model for relations and store them as suggestions.

Inputs come from the task's `result.workflow` (`scope_type`, `scope_id`, `model`, `provider`)
written by `relation_tasks.start_search`. Celery, ECS one-off containers and Lambda all run
this one function. Every model call goes through the gateway, which records usage and bills
the call under the purpose `relation_extraction` with the task id, so a call that happened
stays recorded when the search later fails or is cancelled. The reply a paid call produced is
saved on the task before the suggestions are written, so a redelivery after a killed process
or a failed commit reuses it instead of paying again. Suggestions and the task's completion
commit in one transaction; a search that ends any other way stores no suggestions. A note that
cannot be read ends the search before the model is asked.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from app.auth.dependencies import CurrentUser
from app.cheatsheet.service import Scope, ScopeNotFoundError, ScopeType
from app.cheatsheet.sources import NoteText
from app.core.errors import capture_error
from app.document_parsing.helpers import get_username_by_clerk_id
from app.document_parsing.task_service import TERMINAL_STATUSES, TaskStatus, TaskType, task_manager
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.errors import AgentProviderError, GatewayError, GatewayNotFoundError, UpstreamTimeoutError
from app.gateway.service import get_chat_service
from app.knowledge_map.relation_search import (
    REPLY_SCHEMA,
    ReplyFormatError,
    build_input,
    build_messages,
    check_proposals,
    parse_reply,
)
from app.knowledge_map.relation_tasks import expire_lost
from app.knowledge_map.service import MAX_COURSE_NOTES
from app.knowledge_map.source import UserNotes, course_notes
from app.learning import knowledge_backend
from app.learning.relation_routes import get_relation_service
from app.learning.relation_service import SavedSuggestions
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.llm.reply import TRUNCATED, reply_problem
from app.shared.logger import get_logger

logger = get_logger(__name__)

PURPOSE = "relation_extraction"
# The task result keeps the paid reply until the suggestions and completion commit.
PAID_REPLY_KEY = "paid_reply"
MAX_OUTPUT_TOKENS = 16_000
MODEL_TIMEOUT_SECONDS = 180
# The second attempt tells the model why its first reply was unusable.
MAX_ATTEMPTS = 2
NOTES_UNREADABLE = "Your notes could not be read right now. Nothing was changed or charged; try again."

Progress = Callable[[str, int], None]


class RelationSearchError(RuntimeError):
    """The search cannot give an answer; the message is shown to the user."""


class _Stopped(Exception):
    """The task left PROCESSING (for example it was cancelled) while the worker ran."""


def _used_tokens(response: dict[str, Any], messages: list[dict[str, str]], reply: str) -> int:
    usage = response.get("usage") or {}
    total = usage.get("total_tokens") or (usage.get("prompt_tokens") or 0) + (usage.get("completion_tokens") or 0)
    # About four characters per token, for providers that omit usage.
    return int(total) or (sum(len(message["content"]) for message in messages) + len(reply)) // 4


def ask_model(
    clerk_user_id: str,
    provider: str,
    model: str,
    messages: list[dict[str, str]],
    task_id: str,
    *,
    check_stop: Callable[[], None],
) -> tuple[list[Any], int]:
    """The proposed relations and the tokens spent on them, through the model gateway.

    A truncated or unusable reply is asked for once more with a correction. A refusal, model
    error, missing message, timeout or gateway error is final: the search fails and no reply is
    kept. `check_stop` runs before every request and raises when the task has stopped.
    """
    tokens = 0
    attempt_messages = messages
    rejection: ReplyFormatError | None = None
    try:
        for _ in range(MAX_ATTEMPTS):
            check_stop()
            service = get_chat_service(
                clerk_user_id,
                provider,
                model,
                Capability.CHAT,
                attribution=CallAttribution(PURPOSE, task_id=task_id),
            )
            response = service.generate_response(
                messages=attempt_messages,
                model=model,
                max_tokens=MAX_OUTPUT_TOKENS,
                temperature=0.2,
                timeout=MODEL_TIMEOUT_SECONDS,
                response_format={
                    "type": "json_schema",
                    "json_schema": {"name": "knowledge_relations", "schema": REPLY_SCHEMA},
                },
            )
            problem = reply_problem(response)
            if problem is not None and problem != TRUNCATED:
                raise RelationSearchError(problem)
            choice = (response.get("choices") or [{}])[0]
            content = (choice.get("message") or {}).get("content")
            reply = content if isinstance(content, str) else ""
            tokens += _used_tokens(response, attempt_messages, reply)
            try:
                if problem == TRUNCATED:
                    raise ReplyFormatError("The model reply was cut off before it ended")
                return parse_reply(reply), tokens
            except ReplyFormatError as exc:
                rejection = exc
                logger.warning("Relation search reply rejected: %s", exc)
                attempt_messages = [
                    *messages,
                    {"role": "assistant", "content": reply[:2000] or "(empty)"},
                    {
                        "role": "user",
                        "content": f"That reply was rejected: {exc}. Answer again with only the complete JSON "
                        "object, with fewer relations and shorter quotes if it did not fit.",
                    },
                ]
    except AgentProviderError as exc:
        raise RelationSearchError(exc.message) from exc
    except (EndpointNotFoundError, GatewayNotFoundError) as exc:
        raise RelationSearchError(str(exc)) from exc
    except UpstreamTimeoutError as exc:
        raise RelationSearchError("The model did not answer in time") from exc
    except GatewayError as exc:
        raise RelationSearchError(f"The model call failed: {exc.message}") from exc
    raise RelationSearchError(str(rejection))


def _read_scope(user: CurrentUser, scope: Scope) -> tuple[list[NoteText], bool]:
    """The notes to search, and whether the course holds more than one search reads."""
    notes = UserNotes(user)
    if scope.type is ScopeType.NOTE:
        note = notes.read(scope.id)
        if note is None:
            raise ScopeNotFoundError(scope.id)
        return [note], False
    if not notes.has_course(scope.id):
        raise ScopeNotFoundError(scope.id)
    refs = course_notes(notes.list_notes(), scope.id)
    texts = [note for ref in refs[:MAX_COURSE_NOTES] if (note := notes.read(ref.task_id)) is not None]
    return texts, len(refs) > MAX_COURSE_NOTES


def _stored_paid_reply(task_id: str) -> tuple[list[Any], int] | None:
    """The reply an earlier delivery already paid for, when the task kept one."""
    task = task_manager.get_task(task_id)
    stored = (task.result or {}).get(PAID_REPLY_KEY) if task else None
    if not isinstance(stored, dict):
        return None
    items = stored.get("items")
    tokens = stored.get("tokens")
    if not isinstance(items, list) or isinstance(tokens, bool) or not isinstance(tokens, int):
        return None
    return items, tokens


def _save_paid_reply(task_id: str, items: list[Any], tokens: int) -> None:
    """Keep the reply before the suggestions are written so redelivery does not pay again."""
    if not task_manager.update_task_status(
        task_id,
        TaskStatus.PROCESSING,
        result={PAID_REPLY_KEY: {"items": items, "tokens": tokens}},
    ):
        raise _Stopped()


def _search(
    task_id: str, user: CurrentUser, scope: Scope, *, model: str, provider: str, progress: Progress
) -> dict[str, Any]:
    """Run the search and settle the task as completed; returns the stored result."""
    progress("reading_notes", 10)
    try:
        notes, notes_left_out = _read_scope(user, scope)
    except ScopeNotFoundError:
        raise
    except Exception as exc:
        capture_error(exc, context="relation-extraction-notes")
        raise RelationSearchError(NOTES_UNREADABLE) from exc
    search = build_input(
        notes,
        knowledge_backend.get_knowledge_store().list_match_points(user.clerk_user_id),
        knowledge_backend.get_suggestion_store().meanings(user.clerk_user_id),
    )
    result: dict[str, Any] = {
        "scope_type": scope.type.value,
        "scope_id": scope.id,
        "suggested": 0,
        "dropped": 0,
        "already_decided": 0,
        "point_count": len(search.points),
        "note_count": len(search.notes),
        "sources_truncated": search.truncated or notes_left_out,
        "total_tokens": 0,
    }

    def complete(transaction: Any = None, *, clear_paid_reply: bool = False) -> None:
        stored_result = {**result, PAID_REPLY_KEY: None} if clear_paid_reply else result
        if not task_manager.transition_task(
            task_id,
            TaskStatus.PROCESSING,
            TaskStatus.COMPLETED,
            progress=100,
            current_step="completed",
            result=stored_result,
            transaction=transaction,
        ):
            raise _Stopped()

    stored_reply = _stored_paid_reply(task_id)
    if len(search.points) < 2:
        complete(clear_paid_reply=stored_reply is not None)
        return result

    progress("finding", 30)
    if stored_reply is None:
        items, tokens = ask_model(
            user.clerk_user_id,
            provider,
            model,
            build_messages(search),
            task_id=task_id,
            check_stop=lambda: progress("finding", 30),
        )
        checked = check_proposals(items, search)
        _save_paid_reply(task_id, items, tokens)
    else:
        items, tokens = stored_reply
        checked = check_proposals(items, search)

    def settle(transaction: Any, saved: SavedSuggestions) -> None:
        result.update(
            suggested=saved.saved,
            dropped=checked.dropped,
            already_decided=saved.already_decided,
            total_tokens=tokens,
        )
        complete(transaction, clear_paid_reply=True)

    progress("saving", 90)
    get_relation_service().save_suggestions(
        user.clerk_user_id, checked.relations, searched_task_ids=search.complete, confirm=settle
    )
    return result


def run_relation_extraction(task_id: str) -> None:
    task = task_manager.get_task(task_id)
    if not task or task.type != TaskType.RELATION_EXTRACTION:
        raise RuntimeError(f"Task {task_id} is not a relation search task")
    # A delayed delivery may be the first lookup after the queue window closes.
    if task.status is TaskStatus.PENDING:
        task = expire_lost(task)
    if task.status in TERMINAL_STATUSES:
        return
    workflow = (task.result or {}).get("workflow") or {}
    username = get_username_by_clerk_id(task.clerk_user_id)
    try:
        scope = Scope(ScopeType(workflow["scope_type"]), workflow["scope_id"])
    except (KeyError, ValueError):
        scope = None
    if not username or scope is None:
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="Task owner or scope not found")
        return

    def progress(step: str, pct: int) -> None:
        # The status entry refuses writes on a finished task, which ends this worker's run.
        if not task_manager.update_task_status(task_id, TaskStatus.PROCESSING, progress=pct, current_step=step):
            raise _Stopped()

    try:
        progress("starting", 1)
        result = _search(
            task_id,
            CurrentUser(clerk_user_id=task.clerk_user_id, username=username, role=""),
            scope,
            model=workflow.get("model") or task.model,
            provider=workflow.get("provider", ""),
            progress=progress,
        )
    except _Stopped:
        logger.info("Relation search task %s stopped: it is no longer running", task_id)
        return
    except Exception as exc:
        if isinstance(exc, ScopeNotFoundError):
            message = "Note or course not found"
        elif isinstance(exc, RelationSearchError):
            message = str(exc)[:1000]
            logger.warning("Relation search task %s failed: %s", task_id, exc)
        else:
            message = "Relation search failed"
            capture_error(exc, context="relation-extraction")
            logger.error("Relation search task %s failed", task_id, exc_info=True)
        # Refused when a commit that reported an error did go through: the task stays completed.
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=message)
        return
    logger.info(
        "Relation search finished",
        extra={
            "event_domain": "knowledge",
            "event_action": "relation_extraction",
            "event_outcome": "success",
            "fields": {
                "scope": scope.type.value,
                "points": result["point_count"],
                "suggested": result["suggested"],
                "dropped": result["dropped"],
                "total_tokens": result["total_tokens"],
            },
        },
    )
