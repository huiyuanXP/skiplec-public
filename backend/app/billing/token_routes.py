"""
Token API routes for managing user token balance.

Provides endpoints for:
- Getting current user's token balance
- Admin: Setting user token balance (for testing)
- Admin: Deleting a user (for testing cleanup)
- Admin: Celery task queue status
"""

import os
import secrets
from importlib import import_module
from importlib.util import find_spec
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import Session, func, select

from app.auth.account_store import AccountDeletionBlockedError
from app.auth.dependencies import get_current_user_id
from app.auth.service import delete_user
from app.billing.token_service import TokenHistoryError, TokenService, TransactionFilter, UsageBucket
from app.core import runtime_config
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TaskJob
from app.shared.logger import get_logger

logger = get_logger(__name__)


router = APIRouter()
if settings.is_hosted_mode and find_spec("app.billing.community_routes") is not None:
    router.include_router(import_module("app.billing.community_routes").router)

# Shared token service instance
token_service = TokenService()


def require_admin_key(
    x_admin_key: str | None = Header(None, alias="X-Admin-Key"),
) -> None:
    """Fail closed unless the configured admin key matches."""
    configured_key = os.getenv("ADMIN_API_KEY") or settings.ADMIN_API_KEY
    if not runtime_config.is_strong_admin_api_key(configured_key):
        raise HTTPException(status_code=503, detail="Admin API is not configured")
    if not x_admin_key or not secrets.compare_digest(x_admin_key, configured_key):
        raise HTTPException(status_code=403, detail="Invalid admin key")


class TokenBalanceResponse(BaseModel):
    """Response model for token balance endpoint."""

    balance: float


@router.get("/balance", response_model=TokenBalanceResponse)
def get_token_balance(user_id: str = Depends(get_current_user_id)):
    """
    Get current user's token balance.

    Returns:
        TokenBalanceResponse with current balance
    """
    balance = token_service.get_balance(user_id)
    return TokenBalanceResponse(balance=balance)


class TokenTransactionItem(BaseModel):
    """One ledger row belonging to the signed-in user."""

    id: str
    created_at: str
    amount: float
    kind: Literal["charge", "credit"]
    transaction_type: str
    model: str | None
    total_tokens: int | None
    description: str | None


class TokenTransactionsResponse(BaseModel):
    """One page of the signed-in user's ledger."""

    items: list[TokenTransactionItem]
    page: int
    limit: int
    total: int
    has_more: bool


class UsageBucketItem(BaseModel):
    """Usage totals for one value of a grouping dimension."""

    key: str
    cost: float
    tokens: int | None
    count: int


class TokenUsageSummaryResponse(BaseModel):
    """The signed-in user's metered calls grouped along each usage dimension."""

    days: int
    total_cost: float
    total_tokens: int | None
    total_count: int
    by_day: list[UsageBucketItem]
    by_model: list[UsageBucketItem]
    by_purpose: list[UsageBucketItem]
    by_plugin: list[UsageBucketItem]
    by_provider: list[UsageBucketItem]
    by_capability: list[UsageBucketItem]


@router.get("/transactions", response_model=TokenTransactionsResponse)
def get_own_transactions(
    page: int = Query(1, ge=1, le=100_000),
    limit: int = Query(20, ge=1, le=100),
    kind: Literal["all", "charge", "credit"] = "all",
    transaction_type: str | None = Query(None, min_length=1, max_length=32),
    model: str | None = Query(None, max_length=256),
    user_id: str = Depends(get_current_user_id),
):
    """List the signed-in user's token ledger, newest first.

    ``kind=charge`` returns usage, ``kind=credit`` returns top-ups, and
    ``transaction_type=stripe_payment`` narrows credits to purchases. An
    empty ``model`` selects the rows that have no model (chat turns).
    """
    try:
        history = token_service.list_transactions(
            user_id,
            page=page,
            limit=limit,
            filters=TransactionFilter(kind=kind, transaction_type=transaction_type, model=model),
        )
    except TokenHistoryError as exc:
        raise HTTPException(status_code=503, detail="Token history is temporarily unavailable") from exc

    return TokenTransactionsResponse(
        items=[
            TokenTransactionItem(
                id=entry.id,
                created_at=entry.created_at.isoformat(),
                amount=entry.amount,
                kind=entry.kind,
                transaction_type=entry.transaction_type,
                model=entry.model,
                total_tokens=entry.total_tokens,
                description=entry.description,
            )
            for entry in history.entries
        ],
        page=history.page,
        limit=history.limit,
        total=history.total,
        has_more=history.has_more,
    )


@router.get("/usage-summary", response_model=TokenUsageSummaryResponse)
def get_usage_summary(
    days: int = Query(30, ge=1, le=365),
    user_id: str = Depends(get_current_user_id),
):
    """Summarize where the signed-in user's usage went over the last ``days`` days."""
    try:
        summary = token_service.get_usage_summary(user_id, days=days)
    except TokenHistoryError as exc:
        raise HTTPException(status_code=503, detail="Usage summary is temporarily unavailable") from exc

    def bucket_item(bucket: UsageBucket) -> UsageBucketItem:
        return UsageBucketItem(key=bucket.key, cost=bucket.cost, tokens=bucket.tokens, count=bucket.count)

    return TokenUsageSummaryResponse(
        days=summary.days,
        total_cost=summary.total_cost,
        total_tokens=summary.total_tokens,
        total_count=summary.total_count,
        by_day=[bucket_item(bucket) for bucket in summary.by_day],
        by_model=[bucket_item(bucket) for bucket in summary.by_model],
        by_purpose=[bucket_item(bucket) for bucket in summary.by_purpose],
        by_plugin=[bucket_item(bucket) for bucket in summary.by_plugin],
        by_provider=[bucket_item(bucket) for bucket in summary.by_provider],
        by_capability=[bucket_item(bucket) for bucket in summary.by_capability],
    )


class SetBalanceRequest(BaseModel):
    """Request model for admin set balance endpoint."""

    username: str
    balance: float


class SetBalanceResponse(BaseModel):
    """Response model for admin set balance endpoint."""

    username: str
    old_balance: int
    new_balance: int


@router.post("/admin/set-balance", response_model=SetBalanceResponse)
def admin_set_balance(
    request: SetBalanceRequest,
    _admin_key: None = Depends(require_admin_key),
):
    """
    Admin endpoint to set user's token balance.
    Requires X-Admin-Key header for authentication.
    """
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == request.username)).first()

        if not user:
            raise HTTPException(status_code=404, detail=f"User '{request.username}' not found")

        old_balance = user.token_balance
        user.token_balance = request.balance
        session.add(user)
        session.commit()

        return SetBalanceResponse(
            username=request.username,
            old_balance=old_balance,
            new_balance=request.balance,
        )


class DeleteUserRequest(BaseModel):
    """Request model for admin delete user endpoint."""

    username: str


class DeleteUserResponse(BaseModel):
    """Response model for admin delete user endpoint."""

    username: str
    deleted: bool


@router.post("/admin/delete-user", response_model=DeleteUserResponse)
def admin_delete_user(
    request: DeleteUserRequest,
    _admin_key: None = Depends(require_admin_key),
):
    """
    Admin endpoint to delete the account owning ``username`` (its storage owner key)
    and its data. Requires X-Admin-Key header for authentication.
    """
    try:
        deleted = delete_user(request.username)
    except AccountDeletionBlockedError as exc:
        raise HTTPException(status_code=409, detail="User holds a legacy recovery claim") from exc
    if not deleted:
        raise HTTPException(status_code=404, detail=f"User '{request.username}' not found")

    return DeleteUserResponse(username=request.username, deleted=True)


@router.get("/admin/celery-status")
def admin_celery_status(
    _admin_key: None = Depends(require_admin_key),
) -> dict[str, Any]:
    """
    Admin endpoint to inspect Celery worker and task queue status.

    Returns worker info, active/reserved/scheduled tasks, queue lengths,
    and recent DB task jobs by status.
    """
    result: dict[str, Any] = {}

    # --- Celery worker inspect (only available when using celery backend) ---
    try:
        from app.core.celery_app import celery_app

        inspector = celery_app.control.inspect(timeout=3.0)

        active = inspector.active() or {}
        reserved = inspector.reserved() or {}
        scheduled = inspector.scheduled() or {}
        stats = inspector.stats() or {}

        workers = {}
        for worker_name in set(list(active) + list(reserved) + list(scheduled) + list(stats)):
            worker_stats = stats.get(worker_name, {})
            workers[worker_name] = {
                "active_tasks": active.get(worker_name, []),
                "reserved_tasks": reserved.get(worker_name, []),
                "scheduled_tasks": scheduled.get(worker_name, []),
                "concurrency": worker_stats.get("pool", {}).get("max-concurrency"),
                "total_completed": worker_stats.get("total", {}),
            }

        result["workers"] = workers
        result["worker_count"] = len(workers)

        broker_url = celery_app.conf.broker_url
        if broker_url and broker_url.startswith("redis"):
            import redis

            r = redis.Redis.from_url(broker_url)
            result["queues"] = {
                "default_queue": r.llen("default_queue"),
                "video_queue": r.llen("video_queue"),
            }
    except Exception as e:
        logger.warning(f"Celery/Redis inspect not available: {e}")
        result["workers"] = {}
        result["worker_count"] = 0
        result["worker_note"] = "Celery workers not configured (lambda backend active)"

    # --- DB task jobs summary ---
    try:
        with Session(engine) as session:
            counts = session.exec(select(TaskJob.status, func.count(TaskJob.id)).group_by(TaskJob.status)).all()
            result["db_tasks"] = {status: count for status, count in counts}

            # Recent active tasks (pending + processing)
            active_jobs = session.exec(
                select(TaskJob)
                .where(TaskJob.status.in_(["pending", "processing", "generating_grid"]))
                .order_by(TaskJob.updated_at.desc())
                .limit(20)
            ).all()
            result["active_jobs"] = [
                {
                    "id": j.id,
                    "type": j.type,
                    "status": j.status,
                    "user": j.user,
                    "model": j.model,
                    "progress": j.progress,
                    "display_name": j.display_name,
                    "created_at": j.created_at.isoformat() if j.created_at else None,
                    "updated_at": j.updated_at.isoformat() if j.updated_at else None,
                }
                for j in active_jobs
            ]
    except Exception as e:
        logger.warning(f"DB task query failed: {e}")
        result["db_tasks"] = {"error": str(e)}
        result["active_jobs"] = []

    return result


class SetRoleRequest(BaseModel):
    """Request model for admin set role endpoint."""

    username: str
    role: str  # "user" or "admin"


class SetRoleResponse(BaseModel):
    """Response model for admin set role endpoint."""

    username: str
    old_role: str
    new_role: str


@router.post("/admin/set-role", response_model=SetRoleResponse)
def admin_set_role(
    request: SetRoleRequest,
    _admin_key: None = Depends(require_admin_key),
):
    """
    Admin endpoint to change a user's role.
    Requires X-Admin-Key header for authentication.
    Note: User must re-login after role change to get a new JWT with updated role.
    """
    if request.role not in ("user", "admin"):
        raise HTTPException(status_code=400, detail="Role must be 'user' or 'admin'")

    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == request.username)).first()

        if not user:
            raise HTTPException(status_code=404, detail=f"User '{request.username}' not found")

        old_role = user.role
        user.role = request.role
        session.add(user)
        session.commit()

        return SetRoleResponse(
            username=request.username,
            old_role=old_role,
            new_role=request.role,
        )


class FailStuckTasksRequest(BaseModel):
    """Request model for failing stuck tasks."""

    task_ids: list[str]


@router.post("/admin/fail-stuck-tasks")
def admin_fail_stuck_tasks(
    request: FailStuckTasksRequest,
    _admin_key: None = Depends(require_admin_key),
) -> dict[str, Any]:
    """
    Mark orphaned pending/processing tasks as failed.

    Use after deployment restarts when tasks are stuck in the DB
    but no longer running in Celery workers.
    """
    updated = []
    not_found = []
    skipped = []

    with Session(engine) as session:
        for task_id in request.task_ids:
            job = session.get(TaskJob, task_id)
            if not job:
                not_found.append(task_id)
                continue
            if job.status not in ("pending", "processing", "generating_grid"):
                skipped.append({"id": task_id, "status": job.status})
                continue

            old_status = job.status
            job.status = "failed"
            job.error_message = f"Marked failed by admin (was {old_status}, orphaned after deployment)"
            session.add(job)
            updated.append({"id": task_id, "old_status": old_status})

        session.commit()

    return {
        "updated": updated,
        "not_found": not_found,
        "skipped": skipped,
    }
