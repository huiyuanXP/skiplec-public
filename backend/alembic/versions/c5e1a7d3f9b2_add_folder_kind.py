"""Add note_folders.kind and version so note and paper folders share one table.

Revision ID: c5e1a7d3f9b2
Revises: d5f1a8c3e7b2

The Data API twin is `persistence/sql/0065_folder_kind.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "c5e1a7d3f9b2"
down_revision = "d5f1a8c3e7b2"
branch_labels = None
depends_on = None

KIND_CHECK = "ck_note_folders_kind"


def upgrade() -> None:
    op.add_column(
        "note_folders",
        sa.Column("kind", sa.String(16), nullable=False, server_default="note"),
    )
    op.add_column(
        "note_folders",
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
    )
    op.create_check_constraint(KIND_CHECK, "note_folders", "kind IN ('note', 'paper')")


def downgrade() -> None:
    # The previous schema cannot represent paper folders, so their rows go away with the columns.
    op.execute("DELETE FROM note_folders WHERE kind = 'paper'")
    op.drop_constraint(KIND_CHECK, "note_folders", type_="check")
    op.drop_column("note_folders", "version")
    op.drop_column("note_folders", "kind")
