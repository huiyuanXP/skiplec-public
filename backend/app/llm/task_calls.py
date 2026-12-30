"""Models and Endpoints that produced completed gateway replies for a user's tasks."""

import json

from pydantic import BaseModel
from sqlalchemy import case, func, or_, select
from sqlmodel import Session, col

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import UsageEvent
from app.gateway.billing import STATUS_SUCCESS
from app.persistence.token_ledger import _database


class TaskCall(BaseModel):
    task_id: str
    model: str
    endpoint: str
    estimated: bool
    tokens: int | None


_LIST_TASK_CALLS_SQL = """
SELECT task_id, model, endpoint, bool_or(estimated) AS estimated,
       SUM(
           CASE
               WHEN input_tokens IS NOT NULL
                 OR output_tokens IS NOT NULL
                 OR cache_read_tokens IS NOT NULL
                 OR cache_write_tokens IS NOT NULL
               THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)
                    + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
           END
       ) AS tokens
FROM usage_events
WHERE clerk_user_id = CAST(:clerk_user_id AS text)
  AND status = :status
  AND task_id IN (SELECT jsonb_array_elements_text(CAST(:task_ids AS jsonb)))
GROUP BY task_id, model, endpoint
ORDER BY task_id, model, endpoint
""".strip()


def list_task_calls(clerk_user_id: str, task_ids: list[str]) -> list[TaskCall]:
    # Only success confirms a complete reply. Failed, interrupted and cancelled calls
    # and reclaimed reservations can all leave usage events for unfinished work.
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        rows = _database().query(
            _LIST_TASK_CALLS_SQL,
            {"clerk_user_id": clerk_user_id, "status": STATUS_SUCCESS, "task_ids": json.dumps(task_ids)},
        )
        return [TaskCall.model_validate(row) for row in rows]

    keys = (col(UsageEvent.task_id), col(UsageEvent.model), col(UsageEvent.endpoint))
    estimated = func.count().filter(col(UsageEvent.estimated)) > 0
    reported = or_(
        col(UsageEvent.input_tokens).is_not(None),
        col(UsageEvent.output_tokens).is_not(None),
        col(UsageEvent.cache_read_tokens).is_not(None),
        col(UsageEvent.cache_write_tokens).is_not(None),
    )
    row_tokens = (
        func.coalesce(UsageEvent.input_tokens, 0)
        + func.coalesce(UsageEvent.output_tokens, 0)
        + func.coalesce(UsageEvent.cache_read_tokens, 0)
        + func.coalesce(UsageEvent.cache_write_tokens, 0)
    )
    tokens = func.sum(case((reported, row_tokens)))
    statement = (
        select(*keys, estimated.label("estimated"), tokens.label("tokens"))
        .where(
            col(UsageEvent.clerk_user_id) == clerk_user_id,
            col(UsageEvent.status) == STATUS_SUCCESS,
            col(UsageEvent.task_id).in_(task_ids),
        )
        .group_by(*keys)
        .order_by(*keys)
    )
    with Session(engine) as session:
        return [TaskCall.model_validate(row) for row in session.execute(statement).mappings()]
