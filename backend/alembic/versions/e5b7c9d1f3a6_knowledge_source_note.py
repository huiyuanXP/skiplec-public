"""Store the source note and explanation key of a knowledge point.

Revision ID: e5b7c9d1f3a6
Revises: c9f3a5b7e2d4

The Data API twin is `persistence/sql/0055_knowledge_source_note.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "e5b7c9d1f3a6"
down_revision = "c9f3a5b7e2d4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # SQLite needs a table copy to evaluate a fresh default for each existing row.
    key = "CAST(gen_random_uuid() AS TEXT)"
    if op.get_context().dialect.name == "sqlite":
        key = (
            "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) "
            "|| '-' || substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) "
            "|| '-' || hex(randomblob(6)))"
        )
    with op.batch_alter_table("knowledge_points") as batch:
        batch.add_column(sa.Column("source_task_id", sa.Text(), nullable=True))
        batch.add_column(sa.Column("explanation_key", sa.String(), nullable=False, server_default=sa.text(key)))


def downgrade() -> None:
    op.drop_column("knowledge_points", "explanation_key")
    op.drop_column("knowledge_points", "source_task_id")
