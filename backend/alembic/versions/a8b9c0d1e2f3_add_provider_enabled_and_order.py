"""add provider enabled flag and list order

Revision ID: a8b9c0d1e2f3
Revises: a2b3c4d5e6f7

The Data API twin is `persistence/sql/0018_provider_enabled_order.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "a8b9c0d1e2f3"
down_revision = "a2b3c4d5e6f7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "llm_provider_configs",
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.add_column("llm_provider_configs", sa.Column("sort_order", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("llm_provider_configs", "sort_order")
    op.drop_column("llm_provider_configs", "enabled")
