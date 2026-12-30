"""Add the platform output-token cap, ledger idempotency key and reservation metadata.

Revision ID: e0a1b2c3d4e5
Revises: e1c2d3e4f5a6

The hosted built-in provider stores the administrator's maximum output tokens;
token transactions carry a unique idempotency key so one gateway call settles
at most once, a metadata JSONB column for reservation estimates and reclaim
markers, and a partial index over expired `gateway_compat_reserve` rows. The
Data API twin is `persistence/sql/0040_gateway_billing_caps.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "e0a1b2c3d4e5"
down_revision = "e1c2d3e4f5a6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "platform_provider_config",
        sa.Column("max_output_tokens", sa.Integer(), nullable=False, server_default="32768"),
    )
    op.add_column("token_transactions", sa.Column("idempotency_key", sa.String(length=256), nullable=True))
    op.create_unique_constraint(None, "token_transactions", ["idempotency_key"])
    op.add_column("token_transactions", sa.Column("metadata", postgresql.JSONB(), nullable=True))
    op.create_index(
        "ix_token_transactions_gateway_compat_reserve_created_at",
        "token_transactions",
        ["created_at"],
        postgresql_where=sa.text("transaction_type = 'gateway_compat_reserve'"),
    )


def downgrade() -> None:
    op.drop_index(
        "ix_token_transactions_gateway_compat_reserve_created_at",
        table_name="token_transactions",
    )
    op.drop_column("token_transactions", "metadata")
    op.drop_constraint("token_transactions_idempotency_key_key", "token_transactions", type_="unique")
    op.drop_column("token_transactions", "idempotency_key")
    op.drop_column("platform_provider_config", "max_output_tokens")
