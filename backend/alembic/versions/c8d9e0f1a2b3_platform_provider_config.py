"""Store the hosted platform provider in its own single-row table.

Revision ID: c8d9e0f1a2b3
Revises: b7c8d9e0f1a2

The hosted edition's administrator-managed built-in provider lives in
`platform_provider_config` (one row, primary key 1), keeping
`llm_provider_configs` and its foreign key to `auth_users` untouched for user
rows. The Data API twin is `persistence/sql/0030_platform_provider_config.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "c8d9e0f1a2b3"
down_revision = "b7c8d9e0f1a2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "platform_provider_config",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("driver", sa.String(length=32), nullable=False),
        sa.Column("base_url", sa.String(length=512), nullable=False),
        sa.Column("models_url", sa.String(length=512), nullable=False),
        sa.Column("api_key", sa.Text(), nullable=False),
        sa.Column("default_model", sa.String(length=256), nullable=False),
        sa.Column(
            "model_ids", sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql"), nullable=True
        ),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("platform_provider_config")
