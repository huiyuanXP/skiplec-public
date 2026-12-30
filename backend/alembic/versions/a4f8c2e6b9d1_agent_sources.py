"""Store external Agent Providers with the `agent:` source prefix in task results.

Revision ID: a4f8c2e6b9d1
Revises: c7e9a1b3d5f8

Self-hosted chaptered outline and note-enrichment tasks saved a bare `claude`
or `codex` provider name. Those fields now carry `agent:claude` and
`agent:codex`; a user who owns an endpoint with the same name keeps the stored
endpoint id. The Data API twin is `persistence/sql/0061_agent_sources.sql`.
"""

from alembic import op

revision = "a4f8c2e6b9d1"
down_revision = "c7e9a1b3d5f8"
branch_labels = None
depends_on = None


def _upgrade_field(column: str, task_type: str) -> str:
    value = f"task_jobs.result->'{column}'->>'provider'"
    return f"""
UPDATE task_jobs
SET result = jsonb_set(
    result,
    '{{{column},provider}}',
    to_jsonb('agent:' || ({value}))
)
WHERE type = '{task_type}'
  AND jsonb_typeof(result) = 'object'
  AND jsonb_typeof(result->'{column}') = 'object'
  AND {value} IN ('claude', 'codex')
  AND NOT EXISTS (
      SELECT 1
      FROM llm_provider_configs p
      WHERE p.clerk_user_id = task_jobs.clerk_user_id
        AND p.provider_id = {value}
  )
""".strip()


def _downgrade_field(column: str, task_type: str) -> str:
    value = f"task_jobs.result->'{column}'->>'provider'"
    return f"""
UPDATE task_jobs
SET result = jsonb_set(
    result,
    '{{{column},provider}}',
    to_jsonb(substring({value} from 7))
)
WHERE type = '{task_type}'
  AND jsonb_typeof(result) = 'object'
  AND jsonb_typeof(result->'{column}') = 'object'
  AND {value} IN ('agent:claude', 'agent:codex')
  AND NOT EXISTS (
      SELECT 1
      FROM llm_provider_configs p
      WHERE p.clerk_user_id = task_jobs.clerk_user_id
        AND p.provider_id = substring({value} from 7)
  )
""".strip()


_FIELDS = (
    ("outline_review", "note_generation"),
    ("note_selection", "note_generation"),
    ("workflow", "note_enrichment"),
)


def upgrade() -> None:
    for column, task_type in _FIELDS:
        op.execute(_upgrade_field(column, task_type))


def downgrade() -> None:
    for column, task_type in reversed(_FIELDS):
        op.execute(_downgrade_field(column, task_type))
