"""add note pinning and the search projection's last-modified time

Revision ID: a2b3c4d5e6f7
Revises: f7a8b9c0d1e2

The Data API twin is `persistence/sql/0021_note_operations.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "a2b3c4d5e6f7"
down_revision = "f7a8b9c0d1e2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("task_jobs", sa.Column("note_pinned", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("note_search_documents", sa.Column("modified_at", sa.BigInteger(), nullable=False, server_default="0"))


def downgrade() -> None:
    op.drop_column("note_search_documents", "modified_at")
    op.drop_column("task_jobs", "note_pinned")
