"""Let usage events leave unreported token counts null.

Revision ID: c7e9a1b3d5f8
Revises: e9f1c3a5b7d2

External Agent Providers report token counts only when they know them; a
missing count is stored as NULL and stays distinct from a reported zero. The
Data API twin is `persistence/sql/0060_unknown_usage_tokens.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "c7e9a1b3d5f8"
down_revision = "e9f1c3a5b7d2"
branch_labels = None
depends_on = None

_TOKEN_COLUMNS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")


def upgrade() -> None:
    with op.batch_alter_table("usage_events") as batch:
        for column in _TOKEN_COLUMNS:
            batch.alter_column(
                column,
                existing_type=sa.Integer(),
                nullable=True,
                server_default=None,
            )


def downgrade() -> None:
    for column in _TOKEN_COLUMNS:
        op.execute(f"UPDATE usage_events SET {column} = 0 WHERE {column} IS NULL")
    with op.batch_alter_table("usage_events") as batch:
        for column in _TOKEN_COLUMNS:
            batch.alter_column(
                column,
                existing_type=sa.Integer(),
                nullable=False,
                server_default="0",
            )
