"""Track soft-deleted subtrees on notes and knowledge points."""

import sqlalchemy as sa

from alembic import op

revision = "b1c2d3e4f506"
down_revision = "a0b1c2d3e4f5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "study_branch_trash",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("clerk_user_id", sa.String(256), nullable=False),
        sa.Column("task_id", sa.String(128), nullable=True),
        sa.Column("point_id", sa.String(), nullable=True),
        sa.Column("node_id", sa.String(32), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("deleted_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["point_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.CheckConstraint("(task_id IS NULL) <> (point_id IS NULL)", name="ck_study_branch_owner"),
        sa.UniqueConstraint("clerk_user_id", "task_id", "node_id", name="uq_study_branch_note"),
        sa.UniqueConstraint("clerk_user_id", "point_id", "node_id", name="uq_study_branch_point"),
    )
    op.create_index("ix_study_branch_trash_deleted_at", "study_branch_trash", ["deleted_at"])


def downgrade() -> None:
    op.drop_table("study_branch_trash")
