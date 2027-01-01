"""Remember the automatic knowledge suggestion choice for each note.

Revision ID: e4b8c6a1d3f5
Revises: 49fc571c2dbe

The Data API twin is `persistence/sql/0071_note_suggestion_choice.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "e4b8c6a1d3f5"
down_revision = "49fc571c2dbe"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "knowledge_note_scans",
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
    )


def downgrade() -> None:
    op.drop_column("knowledge_note_scans", "enabled")
