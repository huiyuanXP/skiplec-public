"""Cache the first Markdown heading separately from the filename-based title."""

import sqlalchemy as sa

from alembic import op

revision = "d4a6b8c2e5f7"
down_revision = "e5b7c9d1f3a6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("note_search_documents", sa.Column("heading", sa.String(200), nullable=True))


def downgrade() -> None:
    op.drop_column("note_search_documents", "heading")
