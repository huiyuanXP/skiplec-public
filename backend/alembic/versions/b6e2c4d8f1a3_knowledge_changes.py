"""Record knowledge point edits and merges for undo.

Revision ID: b6e2c4d8f1a3
Revises: c5e1a7d3f9b2

The Data API twin is `persistence/sql/0066_knowledge_changes.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "b6e2c4d8f1a3"
down_revision = "c5e1a7d3f9b2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "knowledge_changes",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("clerk_user_id", sa.Text(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("payload", sa.Text(), nullable=False),
        sa.Column("writer_type", sqlmodel.sql.sqltypes.AutoString(length=16), nullable=True),
        sa.Column("writer_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=True),
        sa.Column("run_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=True),
        sa.Column("group_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=True),
        sa.Column(
            "deleted_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.CheckConstraint("kind IN ('edit', 'merge')", name="knowledge_changes_kind_check"),
        sa.CheckConstraint(
            "writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')",
            name="knowledge_changes_writer_type_check",
        ),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_knowledge_changes_user_kind_deleted",
        "knowledge_changes",
        ["clerk_user_id", "kind", "deleted_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_knowledge_changes_user_kind_deleted", table_name="knowledge_changes")
    op.drop_table("knowledge_changes")
