"""add writers to knowledge points and answers

Revision ID: a7d9e1f3b5c8
Revises: b6c8d0e2f4a6

The Data API twin is `persistence/sql/0052_knowledge_writers.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "a7d9e1f3b5c8"
down_revision = "b6c8d0e2f4a6"
branch_labels = None
depends_on = None

TABLES = ("knowledge_points", "knowledge_answers")


def upgrade() -> None:
    for table in TABLES:
        op.add_column(table, sa.Column("writer_type", sa.String(16), nullable=True))
        op.add_column(table, sa.Column("writer_id", sa.String(256), nullable=True))
        op.add_column(table, sa.Column("run_id", sa.String(256), nullable=True))
        op.add_column(table, sa.Column("group_id", sa.String(64), nullable=True))
        op.create_check_constraint(
            f"{table}_writer_type_check", table, "writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')"
        )


def downgrade() -> None:
    for table in reversed(TABLES):
        op.drop_constraint(f"{table}_writer_type_check", table, type_="check")
        for column in ("group_id", "run_id", "writer_id", "writer_type"):
            op.drop_column(table, column)
