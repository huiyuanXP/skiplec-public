"""Track soft-deleted knowledge points.

Revision ID: d3e4f5a6b7c8
Revises: c2d3e4f5a6b7

The Data API twin is `persistence/sql/0024_knowledge_point_trash.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "d3e4f5a6b7c8"
down_revision = "c2d3e4f5a6b7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("knowledge_points", sa.Column("deleted_at", sa.DateTime(), nullable=True))
    op.create_index(
        "ix_knowledge_points_deleted_at",
        "knowledge_points",
        ["deleted_at"],
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_knowledge_points_deleted_at", table_name="knowledge_points")
    op.drop_column("knowledge_points", "deleted_at")
