"""add chapter progress placement data

Revision ID: b6c8d0e2f4a6
Revises: c9e1f2a3b4d5

The Data API twin is `persistence/sql/0051_chapter_progress_placement.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "b6c8d0e2f4a6"
down_revision = "c9e1f2a3b4d5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "note_reading_progress",
        sa.Column("note_digest", sa.Text(), nullable=False, server_default=""),
    )
    op.alter_column("note_reading_progress", "note_digest", server_default=None)
    op.add_column(
        "note_reading_progress",
        sa.Column("chapters_digest", sa.Text(), nullable=False, server_default=""),
    )
    op.add_column(
        "note_reading_progress",
        sa.Column("outline", sa.Text(), nullable=False, server_default="[]"),
    )
    op.create_table(
        "note_chapter_reads",
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("task_id", sa.String(), nullable=False),
        sa.Column("read_no", sa.Integer(), nullable=False),
        sa.Column("chapter_index", sa.Integer(), nullable=True),
        sa.Column("origin_digest", sa.Text(), nullable=False, server_default=""),
        sa.Column("read_permille", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("manual_complete", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("title", sa.Text(), nullable=False, server_default=""),
        sa.Column("digest", sa.Text(), nullable=False, server_default=""),
        sa.Column("outline", sa.Text(), nullable=False, server_default="[]"),
        sa.PrimaryKeyConstraint("clerk_user_id", "task_id", "read_no"),
        sa.ForeignKeyConstraint(
            ["clerk_user_id", "task_id"],
            ["note_reading_progress.clerk_user_id", "note_reading_progress.task_id"],
            ondelete="CASCADE",
        ),
        sa.CheckConstraint("read_no >= 0", name="note_chapter_reads_no_check"),
        sa.CheckConstraint("chapter_index >= 0", name="note_chapter_reads_index_check"),
        sa.CheckConstraint("length(title) <= 200", name="note_chapter_reads_title_check"),
        sa.CheckConstraint("read_permille BETWEEN 0 AND 1000", name="note_chapter_reads_read_check"),
    )
    op.execute(
        """
        INSERT INTO note_chapter_reads (clerk_user_id, task_id, read_no, chapter_index, read_permille, manual_complete)
        SELECT clerk_user_id, task_id, chapter_index, chapter_index, read_permille, manual_complete
        FROM note_chapter_progress
        WHERE read_permille > 0 OR manual_complete
        """
    )


def downgrade() -> None:
    op.drop_table("note_chapter_reads")
    op.drop_column("note_reading_progress", "chapters_digest")
    op.drop_column("note_reading_progress", "outline")
    op.drop_column("note_reading_progress", "note_digest")
