"""Track trashed cheat sheets, Vibe Study explanations and paper translations.

Revision ID: e4f5a6b7c8d9
Revises: d3e4f5a6b7c8

The Data API twin is `persistence/sql/0025_artifact_trash.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "e4f5a6b7c8d9"
down_revision = "d3e4f5a6b7c8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "artifact_trash",
        sa.Column("clerk_user_id", sa.String(256), primary_key=True),
        sa.Column("kind", sa.String(32), primary_key=True),
        sa.Column("item_id", sa.String(256), primary_key=True),
        sa.Column("name", sa.String(256), nullable=False),
        sa.Column("deleted_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
    )
    op.create_index("ix_artifact_trash_deleted_at", "artifact_trash", ["deleted_at"])


def downgrade() -> None:
    op.drop_index("ix_artifact_trash_deleted_at", table_name="artifact_trash")
    op.drop_table("artifact_trash")
