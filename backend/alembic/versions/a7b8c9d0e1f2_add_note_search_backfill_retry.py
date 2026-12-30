"""Record when a historical note first failed search backfill.

Revision ID: a7b8c9d0e1f2
Revises: f6a7b8c9d0e1
"""

import sqlalchemy as sa

from alembic import op

revision = "a7b8c9d0e1f2"
down_revision = "f6a7b8c9d0e1"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("note_search_documents", sa.Column("backfill_failed_at", sa.BigInteger(), nullable=True))


def downgrade():
    op.drop_column("note_search_documents", "backfill_failed_at")
