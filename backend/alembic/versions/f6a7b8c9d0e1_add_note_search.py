"""Add persistent note search projections.

Revision ID: f6a7b8c9d0e1
Revises: e5f6a7b8c9d0
"""

import sqlalchemy as sa

from alembic import op

revision = "f6a7b8c9d0e1"
down_revision = "e5f6a7b8c9d0"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "note_search_documents",
        sa.Column("username", sa.String(256), primary_key=True),
        sa.Column("task_id", sa.String(256), primary_key=True),
        sa.Column("file_name", sa.String(512), nullable=False),
        sa.Column("title", sa.String(512), nullable=False),
        sa.Column("note_type", sa.String(16), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("search_text", sa.Text(), nullable=False),
        sa.Column("deleted", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("dirty", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.create_table(
        "note_search_states",
        sa.Column("username", sa.String(256), primary_key=True),
        sa.Column("ready", sa.Boolean(), nullable=False, server_default=sa.false()),
    )

    if op.get_bind().dialect.name == "postgresql":
        op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        op.create_index(
            "ix_note_search_documents_text",
            "note_search_documents",
            ["search_text"],
            postgresql_using="gin",
            postgresql_ops={"search_text": "gin_trgm_ops"},
        )


def downgrade():
    op.drop_table("note_search_states")
    op.drop_table("note_search_documents")
