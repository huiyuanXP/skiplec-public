"""add manual chapter completion

Revision ID: e2f3a4b5c6d7
Revises: d1e2f3a4b5c6

The Data API twin is `persistence/sql/0033_chapter_manual_complete.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "e2f3a4b5c6d7"
down_revision = "d1e2f3a4b5c6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "note_chapter_progress",
        sa.Column("manual_complete", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("note_chapter_progress", "manual_complete")
