"""
Admin dashboard API routes.

Provides admin-only endpoints for inspecting all notes, viewing content,
listing materials, and user statistics. All endpoints require admin role.
"""

import mimetypes
import os
import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path as FilePath
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Path, Query
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlmodel import Session, col, func, select

from app.auth.dependencies import CurrentUser, require_admin
from app.core.db import engine
from app.core.db_models import AuthUser, TaskJob, TokenTransaction, UsageEvent
from app.core.errors import capture_error
from app.document_parsing.task_service import ACTIVE_STATUSES
from app.kernel.storage_quota import get_storage_quota_bytes
from app.notes.note_helpers import (
    _get_s3_key_for_task_file,
    _is_auxiliary_note_file,
    _is_note_file,
    _read_file_content,
    _strip_google_fonts,
    _use_object_storage,
)
from app.shared.document_ownership import PAPER_READER_DIR_NAME, paper_reader_root_dir
from app.shared.logger import get_logger
from app.shared.path_helper import build_s3_prefix
from app.shared.s3_service import S3Service
from app.shared.user_paths import _is_within_dir, resolve_user_task_folder, validate_username

logger = get_logger(__name__)
router = APIRouter()

# Non-note output files to exclude from materials listing; note files use note_helpers._is_note_file
_NOTE_OUTPUT_FILES = frozenset({".note_version"})
_EXECUTION_TASK_TYPES = frozenset({"slides", "recording", "note_generation", "paper_parse"})
_USAGE_PURPOSE_TO_TASK_TYPE = {
    "slides_parse": "slides",
    "recording_parse": "recording",
    "note_generation": "note_generation",
    "paper_parse": "paper_parse",
}
_ACTIVE_WORKFLOW_STATUSES = frozenset(status.value for status in ACTIVE_STATUSES)
_WORKFLOW_STATUS_TO_USER_FIELD = {
    "completed": "successful_workflows",
    "failed": "failed_workflows",
    "in_progress": "in_progress_workflows",
    "cancelled": "cancelled_workflows",
}

# Task/document ids may contain Unicode letters; usernames follow validate_username.
_SAFE_TASK_ID_RE = re.compile(r"^[\w\-]+$")


def _is_valid_username(username: str) -> bool:
    try:
        validate_username(username)
    except ValueError:
        return False
    return True


# ── Response Models ──────────────────────────────────────────────────────


class AdminNoteItem(BaseModel):
    id: str
    username: str
    type: str
    status: str
    model: str
    original_filename: str
    short_id: str | None
    display_name: str | None
    created_at: str
    updated_at: str
    error_message: str | None


class AdminNotesResponse(BaseModel):
    notes: list[AdminNoteItem]
    total: int
    page: int
    page_size: int


class AdminNoteContent(BaseModel):
    content: str
    format: str  # "markdown" or "html"


class AdminMaterialFile(BaseModel):
    name: str
    size: int
    last_modified: str
    url: str | None


class AdminMaterialsResponse(BaseModel):
    materials: list[AdminMaterialFile]


class AdminUserItem(BaseModel):
    username: str
    clerk_user_id: str
    role: str
    token_balance: float
    task_count: int
    created_at: str
    last_active: str
    storage_quota_bytes: int | None = None


class AdminUsersResponse(BaseModel):
    users: list[AdminUserItem]
    total: int
    page: int
    page_size: int


class AdminStorageQuotaRequest(BaseModel):
    quota_bytes: int = Field(..., ge=1)


class AdminStorageQuotaResponse(BaseModel):
    username: str
    storage_quota_bytes: int


class AdminTransactionItem(BaseModel):
    id: int
    amount: float
    transaction_type: str
    description: str | None
    model: str | None
    prompt_tokens: int | None
    completion_tokens: int | None
    created_at: str


class AdminTransactionsResponse(BaseModel):
    transactions: list[AdminTransactionItem]
    total: int
    page: int
    page_size: int


class AdminAdjustBalanceRequest(BaseModel):
    amount: float  # positive = add, negative = deduct
    reason: str = Field(..., min_length=1, max_length=500)


class AdminAdjustBalanceResponse(BaseModel):
    new_balance: float


class AdminTaskTokenUsage(BaseModel):
    matched: bool
    transaction_type: str | None = None
    cost: float = 0.0
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    model: str | None = None
    created_at: str | None = None


class AdminWorkflowTaskItem(BaseModel):
    task_id: str
    task_type: str
    status: str
    model: str
    original_filename: str
    display_name: str | None
    error_message: str | None
    created_at: str
    updated_at: str
    token_usage: AdminTaskTokenUsage


class AdminWorkflowItem(BaseModel):
    username: str
    short_id: str
    title: str
    status: str
    created_at: str
    updated_at: str
    note_files: list[str]
    has_markdown_note: bool
    all_tasks_completed: bool
    total_token_spend: float
    total_tokens: int | None
    tasks: list[AdminWorkflowTaskItem]


class AdminOverviewSummary(BaseModel):
    total_workflows: int
    successful_workflows: int
    failed_workflows: int
    in_progress_workflows: int
    cancelled_workflows: int
    workflow_success_rate: float
    total_db_tasks: int
    total_token_spend: float


class AdminStatusBreakdownItem(BaseModel):
    status: str
    count: int


class AdminTokenBreakdownItem(BaseModel):
    task_type: str
    total_cost: float
    total_tokens: int
    task_count: int


class AdminModelBreakdownItem(BaseModel):
    model: str
    total_cost: float
    total_tokens: int
    task_count: int


class AdminActiveUserItem(BaseModel):
    username: str
    workflow_count: int
    successful_workflows: int
    failed_workflows: int
    in_progress_workflows: int
    cancelled_workflows: int
    total_token_spend: float


class AdminDailyOverviewResponse(BaseModel):
    start_datetime: str       # local datetime string as submitted (e.g. "2026-04-04T00:00")
    end_datetime: str         # local datetime string as submitted (e.g. "2026-04-04T23:59")
    utc_offset_minutes: int   # UTC offset used for the query (e.g. 480 for UTC+8)
    summary: AdminOverviewSummary
    status_breakdown: list[AdminStatusBreakdownItem]
    token_breakdown: list[AdminTokenBreakdownItem]
    model_breakdown: list[AdminModelBreakdownItem]
    active_users: list[AdminActiveUserItem]
    workflows: list[AdminWorkflowItem]


# ── Helper ───────────────────────────────────────────────────────────────


def _format_dt(dt: datetime | None) -> str:
    if dt is None:
        return ""
    return dt.isoformat()


def _round_money(value: float | Decimal) -> float:
    return round(float(value), 2)


def _resolve_report_window(
    start_str: str | None,
    end_str: str | None,
    utc_offset_minutes: int,
) -> tuple[str, str, datetime, datetime]:
    """Convert a local datetime range to UTC bounds for DB queries.

    start_str / end_str are ISO datetime strings in the user's local time (e.g. "2026-04-04T00:00").
    utc_offset_minutes is the user's UTC offset in minutes (e.g. 480 for UTC+8, -300 for UTC-5).
    The end bound is exclusive at (end_local + 1 minute) so that "T23:59" captures the full minute.

    DST note: because the caller supplies an explicit offset rather than an IANA timezone name,
    this function applies a fixed shift for the entire range.  If a query spans a DST boundary
    (e.g. UTC-5 EST → UTC-4 EDT) the user should split it at the transition or accept the
    ±1 h edge-case.  This is an intentional trade-off for the simpler UTC-offset UI.
    """
    offset = timedelta(minutes=utc_offset_minutes)

    if start_str and end_str:
        try:
            start_local = datetime.fromisoformat(start_str)
            end_local = datetime.fromisoformat(end_str)
        except ValueError as e:
            raise HTTPException(
                status_code=400,
                detail="Invalid datetime format. Use ISO 8601, e.g. 2026-04-04T00:00",
            ) from e
    else:
        # Default: today 00:00 – 23:59 in the given UTC offset
        now_local = datetime.now(timezone.utc) + offset
        today_str = now_local.date().isoformat()
        start_local = datetime.fromisoformat(f"{today_str}T00:00")
        end_local = datetime.fromisoformat(f"{today_str}T23:59")
        start_str = f"{today_str}T00:00"
        end_str = f"{today_str}T23:59"

    # UTC = local_time - offset  (end_utc is exclusive: includes the full end minute)
    start_utc = (start_local - offset).replace(tzinfo=None)
    end_utc = (end_local - offset + timedelta(minutes=1)).replace(tzinfo=None)
    return start_str, end_str, start_utc, end_utc


def _task_storage_prefixes(username: str, task_id: str) -> tuple[str, str]:
    return (
        build_s3_prefix(username, task_id).rstrip("/") + "/",
        f"users/{username}/{PAPER_READER_DIR_NAME}/{task_id}/",
    )


def _task_storage_dirs(username: str, task_id: str) -> tuple[str, str]:
    return (
        resolve_user_task_folder(username, task_id),
        str(paper_reader_root_dir(username) / task_id),
    )


def _list_task_objects(username: str, task_id: str) -> list[dict]:
    objects: list[dict] = []
    if _use_object_storage():
        s3 = S3Service()
        for prefix in _task_storage_prefixes(username, task_id):
            for obj in s3.list_files(prefix=prefix):
                key = obj.get("name") or ""
                if not key.startswith(prefix):
                    continue
                rel_path = key[len(prefix) :]
                if not rel_path:
                    continue
                objects.append(
                    {
                        "name": rel_path,
                        "size": obj.get("size", 0),
                        "last_modified": obj.get("last_modified"),
                    }
                )
        return objects

    for task_dir in _task_storage_dirs(username, task_id):
        if not os.path.isdir(task_dir):
            continue
        for root, _dirs, filenames in os.walk(task_dir):
            for file_name in filenames:
                full_path = os.path.join(root, file_name)
                rel_path = os.path.relpath(full_path, task_dir)
                try:
                    stat = os.stat(full_path)
                except OSError:
                    continue
                objects.append(
                    {
                        "name": rel_path.replace("\\", "/"),
                        "size": stat.st_size,
                        "last_modified": datetime.fromtimestamp(stat.st_mtime),
                    }
                )
    return objects


def _list_markdown_note_files(username: str, task_id: str) -> list[str]:
    note_files: list[str] = []
    for file_info in _list_task_objects(username, task_id):
        file_name = file_info["name"]
        if "/" in file_name or file_name.startswith("."):
            continue
        if not file_name.lower().endswith(".md") or not _is_note_file(file_name):
            continue
        note_files.append(file_name)
    return sorted(note_files)


def _workflow_status(has_markdown_note: bool, statuses: list[str]) -> str:
    status_counts = Counter(statuses)
    if has_markdown_note:
        return "completed"
    if any(status in _ACTIVE_WORKFLOW_STATUSES for status in statuses):
        return "in_progress"
    if status_counts.get("cancelled", 0) > 0:
        return "cancelled"
    return "failed"


def _build_admin_file_url(username: str, task_id: str, file_path: str) -> str:
    encoded_path = quote(file_path, safe="/")
    return f"/api/admin/notes/{quote(username)}/{quote(task_id)}/file/{encoded_path}"


def _sum_known_tokens(values: Iterable[int | None]) -> int | None:
    known = [value for value in values if value is not None]
    return sum(known) if known else None


def _event_tokens(event: UsageEvent) -> int:
    return sum(
        value or 0
        for value in (event.input_tokens, event.output_tokens, event.cache_read_tokens, event.cache_write_tokens)
    )


def _build_task_token_usage(events: list[UsageEvent]) -> AdminTaskTokenUsage:
    """Sum the metered gateway calls made for one task, skipping unreported counts."""
    if not events:
        return AdminTaskTokenUsage(matched=False)

    prompt_tokens = _sum_known_tokens(
        value
        for event in events
        for value in (event.input_tokens, event.cache_read_tokens, event.cache_write_tokens)
    )
    completion_tokens = _sum_known_tokens(event.output_tokens for event in events)
    total_tokens = _sum_known_tokens(
        value
        for event in events
        for value in (event.input_tokens, event.output_tokens, event.cache_read_tokens, event.cache_write_tokens)
    )
    latest = max(events, key=lambda e: e.created_at)
    # The task's model is the one that used the most tokens; parsing calls count none.
    main = max(events, key=_event_tokens)
    return AdminTaskTokenUsage(
        matched=True,
        transaction_type=main.purpose,
        cost=_round_money(sum(float(e.amount) for e in events)),
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        model=main.model or None,
        created_at=_format_dt(latest.created_at),
    )


def _summarize_window_usage(
    rows: list[tuple[UsageEvent, str]],
) -> tuple[dict[str, dict[str, float | int]], dict[str, dict[str, float | int]], dict[str, float]]:
    """Cost and tokens of the window by task type and by model, plus spend per username.

    Every charge adds cost and tokens; the task count covers the distinct task ids among them.
    """
    by_type: dict[str, dict[str, float | int]] = defaultdict(lambda: {"total_cost": 0.0, "total_tokens": 0})
    by_model: dict[str, dict[str, float | int]] = defaultdict(lambda: {"total_cost": 0.0, "total_tokens": 0})
    spend_by_user: dict[str, float] = defaultdict(float)
    tasks_by_group: dict[tuple[str, str], set[str]] = defaultdict(set)
    for event, username in rows:
        cost = float(event.amount)
        tokens = _event_tokens(event)
        spend_by_user[username] += cost
        for dimension, groups, key in (
            ("type", by_type, _USAGE_PURPOSE_TO_TASK_TYPE[event.purpose]),
            ("model", by_model, event.model or "unknown"),
        ):
            groups[key]["total_cost"] = float(groups[key]["total_cost"]) + cost
            groups[key]["total_tokens"] = int(groups[key]["total_tokens"]) + tokens
            if event.task_id:
                tasks_by_group[(dimension, key)].add(event.task_id)
    for dimension, groups in (("type", by_type), ("model", by_model)):
        for key, metrics in groups.items():
            metrics["task_count"] = len(tasks_by_group[(dimension, key)])
    return by_type, by_model, spend_by_user


def _read_task_text_content(username: str, task_id: str, file_name: str) -> str | None:
    if ".." in FilePath(file_name).parts:
        return None
    if _use_object_storage():
        s3 = S3Service()
        keys = [
            _get_s3_key_for_task_file(username, task_id, file_name),
            f"users/{username}/{PAPER_READER_DIR_NAME}/{task_id}/{file_name}",
        ]
        for key in keys:
            if not key:
                continue
            data = s3.get_object_bytes(key)
            if data is None:
                continue
            try:
                return data.decode("utf-8")
            except UnicodeDecodeError:
                logger.warning("Decode error for admin note file %s/%s/%s", username, task_id, file_name)
                return None
        return None
    content = _read_file_content(username, task_id, file_name)
    if content is not None:
        return content
    paper_dir = str(paper_reader_root_dir(username) / task_id)
    paper_path = FilePath(paper_dir, file_name).resolve()
    if not _is_within_dir(str(paper_path), paper_dir) or not paper_path.is_file():
        return None
    return paper_path.read_text(encoding="utf-8", errors="replace")


# ── Endpoints ────────────────────────────────────────────────────────────


@router.get("/overview/daily", response_model=AdminDailyOverviewResponse)
def get_daily_overview(
    start: str | None = Query(None),         # local ISO datetime, e.g. "2026-04-04T00:00"
    end: str | None = Query(None),           # local ISO datetime, e.g. "2026-04-04T23:59"
    utc_offset: int = Query(480),            # UTC offset in minutes (480 = UTC+8)
    _admin: CurrentUser = Depends(require_admin),
):
    start_dt, end_dt, start_utc, end_utc = _resolve_report_window(start, end, utc_offset)

    try:
        with Session(engine) as session:
            task_rows = session.exec(
                select(TaskJob, AuthUser.username)
                .join(AuthUser, TaskJob.clerk_user_id == AuthUser.clerk_user_id)
                .where(
                    TaskJob.created_at >= start_utc,
                    TaskJob.created_at < end_utc,
                    TaskJob.short_id.is_not(None),
                    TaskJob.short_id != "welcome",
                    TaskJob.type.in_(tuple(_EXECUTION_TASK_TYPES)),
                )
                .order_by(col(TaskJob.created_at).desc(), col(TaskJob.id))
            ).all()

            events = session.exec(
                select(UsageEvent)
                .where(col(UsageEvent.task_id).in_([task.id for task, _username in task_rows]))
                .order_by(col(UsageEvent.created_at), col(UsageEvent.call_id))
            ).all()

            # Charges copied from the ledger carry no task id, so day totals read by time.
            window_events = session.exec(
                select(UsageEvent, AuthUser.username)
                .join(AuthUser, UsageEvent.clerk_user_id == AuthUser.clerk_user_id)
                .where(
                    UsageEvent.created_at >= start_utc,
                    UsageEvent.created_at < end_utc,
                    col(UsageEvent.purpose).in_(tuple(_USAGE_PURPOSE_TO_TASK_TYPE)),
                )
            ).all()

        events_by_task: dict[str, list[UsageEvent]] = defaultdict(list)
        for event in events:
            events_by_task[event.task_id or ""].append(event)

        status_counts: Counter[str] = Counter()
        token_by_type, token_by_model, spend_by_user = _summarize_window_usage(list(window_events))
        active_user_rollup: dict[str, dict[str, float | int]] = defaultdict(
            lambda: {
                "workflow_count": 0,
                "successful_workflows": 0,
                "failed_workflows": 0,
                "in_progress_workflows": 0,
                "cancelled_workflows": 0,
            }
        )

        grouped_tasks: dict[tuple[str, str], list[TaskJob]] = defaultdict(list)
        for task, username in task_rows:
            grouped_tasks[(username, task.short_id or "")].append(task)

        workflows: list[AdminWorkflowItem] = []
        for (username, short_id), tasks in grouped_tasks.items():
            note_files = _list_markdown_note_files(username, short_id)
            has_markdown_note = bool(note_files)
            workflow_task_items: list[AdminWorkflowTaskItem] = []
            workflow_total_cost = 0.0
            workflow_total_tokens: int | None = None
            for task in sorted(tasks, key=lambda item: (item.created_at, item.id)):
                token_usage = _build_task_token_usage(events_by_task.get(task.id, []))
                workflow_total_cost += token_usage.cost
                workflow_total_tokens = _sum_known_tokens([workflow_total_tokens, token_usage.total_tokens])

                workflow_task_items.append(
                    AdminWorkflowTaskItem(
                        task_id=task.id,
                        task_type=task.type,
                        status=task.status,
                        model=task.model or "",
                        original_filename=task.original_filename or "",
                        display_name=task.display_name,
                        error_message=task.error_message,
                        created_at=_format_dt(task.created_at),
                        updated_at=_format_dt(task.updated_at),
                        token_usage=token_usage,
                    )
                )

            created_at = min(task.created_at for task in tasks)
            updated_at = max(task.updated_at for task in tasks)
            workflow_status = _workflow_status(has_markdown_note, [task.status for task in tasks])
            status_counts[workflow_status] += 1

            note_task = next((task for task in tasks if task.type == "note_generation"), None)
            title = (
                (note_files[0] if note_files else None)
                or (note_task and (note_task.original_filename or note_task.display_name))
                or short_id
            )

            active_user_rollup[username]["workflow_count"] = int(active_user_rollup[username]["workflow_count"]) + 1
            status_field = _WORKFLOW_STATUS_TO_USER_FIELD[workflow_status]
            active_user_rollup[username][status_field] = (
                int(active_user_rollup[username][status_field]) + 1
            )
            workflows.append(
                AdminWorkflowItem(
                    username=username,
                    short_id=short_id,
                    title=title,
                    status=workflow_status,
                    created_at=_format_dt(created_at),
                    updated_at=_format_dt(updated_at),
                    note_files=note_files,
                    has_markdown_note=has_markdown_note,
                    all_tasks_completed=all(task.status == "completed" for task in tasks),
                    total_token_spend=_round_money(workflow_total_cost),
                    total_tokens=workflow_total_tokens,
                    tasks=workflow_task_items,
                )
            )

        workflows.sort(key=lambda item: (item.created_at, item.short_id), reverse=True)

        total_workflows = len(workflows)
        successful_workflows = status_counts.get("completed", 0)
        failed_workflows = status_counts.get("failed", 0)
        in_progress_workflows = status_counts.get("in_progress", 0)
        cancelled_workflows = status_counts.get("cancelled", 0)
        total_token_spend = _round_money(sum(spend_by_user.values()))

        status_breakdown = [
            AdminStatusBreakdownItem(status=status, count=count)
            for status, count in sorted(status_counts.items(), key=lambda item: (-item[1], item[0]))
        ]
        token_breakdown = [
            AdminTokenBreakdownItem(
                task_type=task_type,
                total_cost=_round_money(metrics["total_cost"]),
                total_tokens=int(metrics["total_tokens"]),
                task_count=int(metrics["task_count"]),
            )
            for task_type, metrics in sorted(
                token_by_type.items(),
                key=lambda item: (-float(item[1]["total_cost"]), item[0]),
            )
        ]
        model_breakdown = [
            AdminModelBreakdownItem(
                model=model,
                total_cost=_round_money(metrics["total_cost"]),
                total_tokens=int(metrics["total_tokens"]),
                task_count=int(metrics["task_count"]),
            )
            for model, metrics in sorted(
                token_by_model.items(),
                key=lambda item: (-float(item[1]["total_cost"]), item[0]),
            )
        ]
        active_users = [
            AdminActiveUserItem(
                username=username,
                workflow_count=int(metrics["workflow_count"]),
                successful_workflows=int(metrics["successful_workflows"]),
                failed_workflows=int(metrics["failed_workflows"]),
                in_progress_workflows=int(metrics["in_progress_workflows"]),
                cancelled_workflows=int(metrics["cancelled_workflows"]),
                total_token_spend=_round_money(spend_by_user.get(username, 0.0)),
            )
            for username, metrics in sorted(
                active_user_rollup.items(),
                key=lambda item: (-int(item[1]["workflow_count"]), item[0]),
            )
        ]

        return AdminDailyOverviewResponse(
            start_datetime=start_dt,
            end_datetime=end_dt,
            utc_offset_minutes=utc_offset,
            summary=AdminOverviewSummary(
                total_workflows=total_workflows,
                successful_workflows=successful_workflows,
                failed_workflows=failed_workflows,
                in_progress_workflows=in_progress_workflows,
                cancelled_workflows=cancelled_workflows,
                workflow_success_rate=round((successful_workflows / total_workflows) * 100, 2) if total_workflows else 0.0,
                total_db_tasks=len(task_rows),
                total_token_spend=total_token_spend,
            ),
            status_breakdown=status_breakdown,
            token_breakdown=token_breakdown,
            model_breakdown=model_breakdown,
            active_users=active_users,
            workflows=workflows,
        )

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-daily-overview")
        raise HTTPException(status_code=500, detail="Failed to build admin overview") from e


@router.get("/notes", response_model=AdminNotesResponse)
def list_all_notes(
    sort_by: str = Query("date", pattern="^(user|date)$"),
    status: str | None = Query(None, pattern="^(completed|failed|processing|pending)$"),
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    _admin: CurrentUser = Depends(require_admin),
):
    """List all notes across all users from task_jobs table."""
    try:
        with Session(engine) as session:
            # Base query: exclude welcome tasks
            base_query = select(TaskJob, AuthUser.username).join(
                AuthUser, TaskJob.clerk_user_id == AuthUser.clerk_user_id
            ).where(
                (TaskJob.short_id != "welcome") | (TaskJob.short_id.is_(None))  # type: ignore[union-attr]
            )

            if status:
                base_query = base_query.where(TaskJob.status == status)

            # Count total
            count_query = select(func.count()).select_from(base_query.subquery())
            total = session.exec(count_query).one()

            # Sort
            if sort_by == "user":
                base_query = base_query.order_by(col(AuthUser.username), col(TaskJob.created_at).desc())
            else:
                base_query = base_query.order_by(col(TaskJob.created_at).desc())

            # Paginate
            offset = (page - 1) * page_size
            base_query = base_query.offset(offset).limit(page_size)

            results = session.exec(base_query).all()

            notes = [
                AdminNoteItem(
                    id=task.id,
                    username=username,
                    type=task.type,
                    status=task.status,
                    model=task.model or "",
                    original_filename=task.original_filename or "",
                    short_id=task.short_id,
                    display_name=task.display_name,
                    created_at=_format_dt(task.created_at),
                    updated_at=_format_dt(task.updated_at),
                    error_message=task.error_message,
                )
                for task, username in results
            ]

            return AdminNotesResponse(
                notes=notes,
                total=total,
                page=page,
                page_size=page_size,
            )

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-list-notes")
        raise HTTPException(status_code=500, detail="Failed to list notes") from e


@router.get("/notes/{username}/{task_id}/content", response_model=AdminNoteContent)
def get_note_content(
    username: str = Path(..., min_length=1, max_length=100),
    task_id: str = Path(..., min_length=1, max_length=100),
    _admin: CurrentUser = Depends(require_admin),
):
    """Get note content for any user's task."""
    if not _is_valid_username(username) or not _SAFE_TASK_ID_RE.match(task_id):
        raise HTTPException(status_code=400, detail="Invalid username or task_id")
    try:
        for candidate in ("note.md", "note.html"):
            content = _read_task_text_content(username, task_id, candidate)
            if content:
                if candidate.endswith(".md"):
                    return AdminNoteContent(content=content, format="markdown")
                return AdminNoteContent(content=_strip_google_fonts(content), format="html")

        for file_info in _list_task_objects(username, task_id):
            file_name = file_info["name"].split("/")[-1]
            if not _is_note_file(file_name):
                continue
            content = _read_task_text_content(username, task_id, file_info["name"])
            if content:
                if file_name.endswith(".md"):
                    return AdminNoteContent(content=content, format="markdown")
                return AdminNoteContent(content=_strip_google_fonts(content), format="html")

        raise HTTPException(status_code=404, detail="Note content not found")

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-get-note-content")
        raise HTTPException(status_code=500, detail="Failed to read note content") from e


@router.get("/notes/{username}/{task_id}/materials", response_model=AdminMaterialsResponse)
def list_task_materials(
    username: str = Path(..., min_length=1, max_length=100),
    task_id: str = Path(..., min_length=1, max_length=100),
    _admin: CurrentUser = Depends(require_admin),
):
    """List S3/local materials (source files) for a task."""
    if not _is_valid_username(username) or not _SAFE_TASK_ID_RE.match(task_id):
        raise HTTPException(status_code=400, detail="Invalid username or task_id")
    try:
        materials: list[AdminMaterialFile] = []

        for file_info in _list_task_objects(username, task_id):
            rel_path = file_info["name"]
            file_name = rel_path.split("/")[-1]
            if (
                file_name in _NOTE_OUTPUT_FILES
                or _is_auxiliary_note_file(file_name)
                or _is_note_file(file_name)
                or not file_name
            ):
                continue

            last_mod = file_info.get("last_modified")
            materials.append(
                AdminMaterialFile(
                    name=rel_path,
                    size=int(file_info.get("size", 0)),
                    last_modified=last_mod.isoformat() if isinstance(last_mod, datetime) else "",
                    url=_build_admin_file_url(username, task_id, rel_path),
                )
            )

        return AdminMaterialsResponse(materials=materials)

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-list-materials")
        raise HTTPException(status_code=500, detail="Failed to list materials") from e


@router.get("/users", response_model=AdminUsersResponse)
def list_all_users(
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    _admin: CurrentUser = Depends(require_admin),
):
    """List all users with task counts and stats."""
    try:
        with Session(engine) as session:
            # Count total users
            total = session.exec(select(func.count()).select_from(AuthUser)).one()

            # Get paginated users
            offset = (page - 1) * page_size
            users = session.exec(
                select(AuthUser).order_by(col(AuthUser.updated_at).desc()).offset(offset).limit(page_size)
            ).all()

            # Count tasks per user in a single query
            task_counts_query = select(TaskJob.clerk_user_id, func.count(TaskJob.id)).group_by(TaskJob.clerk_user_id)
            task_counts_raw = session.exec(task_counts_query).all()
            task_counts = {row[0]: row[1] for row in task_counts_raw}

            user_items = [
                AdminUserItem(
                    username=user.username,
                    clerk_user_id=user.clerk_user_id,
                    role=user.role,
                    token_balance=float(user.token_balance),
                    task_count=task_counts.get(user.clerk_user_id, 0),
                    created_at=_format_dt(user.created_at),
                    last_active=_format_dt(user.updated_at),
                    storage_quota_bytes=get_storage_quota_bytes(user.clerk_user_id),
                )
                for user in users
            ]

            return AdminUsersResponse(
                users=user_items,
                total=total,
                page=page,
                page_size=page_size,
            )

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-list-users")
        raise HTTPException(status_code=500, detail="Failed to list users") from e


@router.put("/users/{username}/storage-quota", response_model=AdminStorageQuotaResponse)
def set_user_storage_quota(
    request: AdminStorageQuotaRequest,
    username: str = Path(..., min_length=1, max_length=100),
    _admin: CurrentUser = Depends(require_admin),
):
    """Set one hosted user's storage quota in bytes (administrator only)."""
    if not _is_valid_username(username):
        raise HTTPException(status_code=400, detail="Invalid username")
    from app.kernel.storage_quota import StorageQuotaError, set_storage_quota_bytes

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
        if user is None:
            raise HTTPException(status_code=404, detail="User not found")
        clerk_user_id = user.clerk_user_id
    try:
        value = set_storage_quota_bytes(clerk_user_id, request.quota_bytes)
    except StorageQuotaError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return AdminStorageQuotaResponse(username=username, storage_quota_bytes=value)


@router.get("/users/{username}/transactions", response_model=AdminTransactionsResponse)
def get_user_transactions(
    username: str = Path(..., min_length=1, max_length=100),
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    _admin: CurrentUser = Depends(require_admin),
):
    """Get token transaction history for a specific user."""
    if not _is_valid_username(username):
        raise HTTPException(status_code=400, detail="Invalid username")
    try:
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
            if not user:
                raise HTTPException(status_code=404, detail="User not found")

            base_query = select(TokenTransaction).where(TokenTransaction.clerk_user_id == user.clerk_user_id)

            total = session.exec(select(func.count()).select_from(base_query.subquery())).one()

            offset = (page - 1) * page_size
            txns = session.exec(
                base_query.order_by(col(TokenTransaction.created_at).desc()).offset(offset).limit(page_size)
            ).all()

            items = [
                AdminTransactionItem(
                    id=t.id,
                    amount=float(t.amount),
                    transaction_type=t.transaction_type,
                    description=t.description,
                    model=t.model,
                    prompt_tokens=t.prompt_tokens,
                    completion_tokens=t.completion_tokens,
                    created_at=_format_dt(t.created_at),
                )
                for t in txns
            ]

            return AdminTransactionsResponse(
                transactions=items,
                total=total,
                page=page,
                page_size=page_size,
            )

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-user-transactions")
        raise HTTPException(status_code=500, detail="Failed to get transactions") from e


@router.post("/users/{username}/adjust-balance", response_model=AdminAdjustBalanceResponse)
def adjust_user_balance(
    body: AdminAdjustBalanceRequest,
    username: str = Path(..., min_length=1, max_length=100),
    admin: CurrentUser = Depends(require_admin),
):
    """Add or deduct tokens from a user's balance."""
    if not _is_valid_username(username):
        raise HTTPException(status_code=400, detail="Invalid username")
    if body.amount == 0:
        raise HTTPException(status_code=400, detail="Amount must be non-zero")
    try:
        with Session(engine) as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == username).with_for_update()).first()
            if not user:
                raise HTTPException(status_code=404, detail="User not found")

            new_balance = max(0.0, float(user.token_balance) + body.amount)
            user.token_balance = new_balance
            session.add(user)

            transaction = TokenTransaction(
                clerk_user_id=user.clerk_user_id,
                amount=body.amount,
                transaction_type="admin_adjustment",
                description=f"[{admin.username}] {body.reason}",
            )
            session.add(transaction)
            session.commit()

            logger.info(
                "[Admin] %s adjusted %s balance by %f, new balance=%f, reason=%s",
                admin.username,
                username,
                body.amount,
                new_balance,
                body.reason,
            )

            return AdminAdjustBalanceResponse(new_balance=new_balance)

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-adjust-balance")
        raise HTTPException(status_code=500, detail="Failed to adjust balance") from e


@router.get("/notes/{username}/{task_id}/file/{file_path:path}")
def get_admin_note_file(
    username: str = Path(..., min_length=1, max_length=100),
    task_id: str = Path(..., min_length=1, max_length=100),
    file_path: str = Path(...),
    _admin: CurrentUser = Depends(require_admin),
):
    """Serve files from any user's task folder. Admin only."""
    if not _is_valid_username(username) or not _SAFE_TASK_ID_RE.match(task_id):
        raise HTTPException(status_code=400, detail="Invalid username or task_id")
    if ".." in FilePath(file_path).parts:
        raise HTTPException(status_code=403, detail="Path traversal denied")

    try:
        if _use_object_storage():
            s3 = S3Service()
            rel_path = FilePath(file_path).as_posix()
            keys = [
                _get_s3_key_for_task_file(username, task_id, rel_path),
                f"users/{username}/{PAPER_READER_DIR_NAME}/{task_id}/{rel_path}",
            ]
            obj = None
            for key in keys:
                if not key:
                    continue
                try:
                    obj = s3.s3_client.get_object(Bucket=s3.bucket_name, Key=key)
                    break
                except Exception:
                    obj = None
            if obj is None:
                raise HTTPException(status_code=404, detail="File not found")
            media_type = obj.get("ContentType") or mimetypes.guess_type(file_path)[0] or "application/octet-stream"
            return StreamingResponse(obj["Body"].iter_chunks(), media_type=media_type)

        for task_dir in _task_storage_dirs(username, task_id):
            full_path = FilePath(task_dir, file_path).resolve()
            if not _is_within_dir(str(full_path), task_dir):
                raise HTTPException(status_code=403, detail="Path traversal denied")
            if full_path.exists() and full_path.is_file():
                media_type = mimetypes.guess_type(str(full_path))[0] or "application/octet-stream"
                return FileResponse(str(full_path), media_type=media_type)
        raise HTTPException(status_code=404, detail="File not found")

    except HTTPException:
        raise
    except Exception as e:
        capture_error(e, context="admin-get-note-file")
        raise HTTPException(status_code=500, detail="Failed to serve file") from e
