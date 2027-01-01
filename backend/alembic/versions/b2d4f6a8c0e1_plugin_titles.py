"""Store the localized names of plugins that have saved documents.

Revision ID: b2d4f6a8c0e1
Revises: e4b8c6a1d3f5

The Data API twin is `persistence/sql/0072_plugin_titles.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "b2d4f6a8c0e1"
down_revision = "e4b8c6a1d3f5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "plugin_titles",
        sa.Column("plugin_id", sa.String(64), nullable=False),
        sa.Column("titles", JSONB, nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.PrimaryKeyConstraint("plugin_id"),
    )


def downgrade() -> None:
    op.drop_table("plugin_titles")
