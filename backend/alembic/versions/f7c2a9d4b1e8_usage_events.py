"""Meter gateway calls in usage_events.

Revision ID: f7c2a9d4b1e8
Revises: a3d5e7f9b1c2

Creates the usage table, widens ledger amounts to six decimals so one small call
keeps its cost, copies the existing usage charges into the table once and drops
the per-page paper parse price. The Data API twin is
`persistence/sql/0047_usage_events.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "f7c2a9d4b1e8"
down_revision = "a3d5e7f9b1c2"
branch_labels = None
depends_on = None

# A gateway ledger row keeps its call id, so a call billed by both paths is one event.
_BACKFILL = """
INSERT INTO usage_events (
    call_id, clerk_user_id, purpose, plugin, provider, endpoint, capability, model, task_id, unit, quantity,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, amount, status, estimated, created_at
)
SELECT
    CASE
        WHEN idempotency_key LIKE 'gateway:%' THEN substr(idempotency_key, 9)
        WHEN idempotency_key LIKE 'gateway_compat:%' THEN substr(idempotency_key, 16)
        ELSE 'ledger:' || CAST(id AS VARCHAR(20))
    END,
    clerk_user_id, transaction_type, '', '', '', '', COALESCE(model, ''), NULL, 'tokens',
    COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0),
    COALESCE(prompt_tokens, 0), COALESCE(completion_tokens, 0), 0, 0,
    -amount, 'success', FALSE, created_at
FROM token_transactions
WHERE amount < 0
  AND transaction_type NOT IN ('admin_adjustment', 'gateway_compat_reserve')
ON CONFLICT (call_id) DO NOTHING
"""


def upgrade() -> None:
    op.create_table(
        "usage_events",
        sa.Column("call_id", sa.String(128), primary_key=True),
        sa.Column("clerk_user_id", sa.String(256), nullable=False),
        sa.Column("purpose", sa.String(32), nullable=False),
        sa.Column("plugin", sa.String(64), nullable=False, server_default=""),
        sa.Column("provider", sa.String(64), nullable=False, server_default=""),
        sa.Column("endpoint", sa.String(64), nullable=False, server_default=""),
        sa.Column("capability", sa.String(32), nullable=False, server_default=""),
        sa.Column("model", sa.String(256), nullable=False, server_default=""),
        sa.Column("task_id", sa.String(256), nullable=True),
        sa.Column("unit", sa.String(16), nullable=False, server_default="tokens"),
        sa.Column("quantity", sa.Numeric(18, 3), nullable=False, server_default="0"),
        sa.Column("input_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("output_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("cache_read_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("cache_write_tokens", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("amount", sa.Numeric(18, 6), nullable=False, server_default="0"),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("estimated", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_usage_events_user_created_at", "usage_events", ["clerk_user_id", "created_at"])
    op.create_index("ix_usage_events_task_id", "usage_events", ["task_id"])
    with op.batch_alter_table("auth_users") as batch:
        batch.alter_column("token_balance", type_=sa.Numeric(18, 6), existing_type=sa.Numeric(12, 2))
    with op.batch_alter_table("token_transactions") as batch:
        batch.alter_column("amount", type_=sa.Numeric(18, 6), existing_type=sa.Numeric(12, 2))
    with op.batch_alter_table("platform_provider_config") as batch:
        batch.drop_column("paper_parse_price_per_page")
    op.execute(_BACKFILL)


def downgrade() -> None:
    op.add_column("platform_provider_config", sa.Column("paper_parse_price_per_page", sa.Float(), nullable=True))
    with op.batch_alter_table("token_transactions") as batch:
        batch.alter_column("amount", type_=sa.Numeric(12, 2), existing_type=sa.Numeric(18, 6))
    with op.batch_alter_table("auth_users") as batch:
        batch.alter_column("token_balance", type_=sa.Numeric(12, 2), existing_type=sa.Numeric(18, 6))
    op.drop_index("ix_usage_events_task_id", table_name="usage_events")
    op.drop_index("ix_usage_events_user_created_at", table_name="usage_events")
    op.drop_table("usage_events")
