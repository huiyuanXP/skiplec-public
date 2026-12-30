"""add note reading progress and chapter progress

Revision ID: f7a8b9c0d1e2
Revises: e1f2a3b4c5d6

The Data API twin is `persistence/sql/0016_reading_progress.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "f7a8b9c0d1e2"
down_revision = "e1f2a3b4c5d6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "note_reading_progress",
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("task_id", sa.String(), nullable=False),
        sa.Column("furthest_permille", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("linked_at", sa.DateTime(), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("clerk_user_id", "task_id"),
        sa.CheckConstraint("furthest_permille BETWEEN 0 AND 1000", name="note_reading_progress_furthest_check"),
    )
    op.create_table(
        "note_chapter_progress",
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("task_id", sa.String(), nullable=False),
        sa.Column("chapter_index", sa.Integer(), nullable=False),
        sa.Column("title", sa.String(), nullable=False, server_default=""),
        sa.Column("read_permille", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("point_ids", sa.Text(), nullable=False, server_default="[]"),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("clerk_user_id", "task_id", "chapter_index"),
        sa.CheckConstraint("chapter_index >= 0", name="note_chapter_progress_index_check"),
        sa.CheckConstraint("length(title) <= 200", name="note_chapter_progress_title_check"),
        sa.CheckConstraint("read_permille BETWEEN 0 AND 1000", name="note_chapter_progress_read_check"),
    )


def downgrade() -> None:
    op.drop_table("note_chapter_progress")
    op.drop_table("note_reading_progress")
