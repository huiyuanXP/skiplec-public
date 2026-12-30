"""add translation attempts

Revision ID: c9e1f2a3b4d5
Revises: a7d3c9e1f482

The Data API twin is `persistence/sql/0050_translation_attempts.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "c9e1f2a3b4d5"
down_revision = "a7d3c9e1f482"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "translation_attempts",
        sa.Column("attempt_key", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("attempt_id", sqlmodel.sql.sqltypes.AutoString(length=36), nullable=False),
        sa.Column("failure", sa.Text(), nullable=True),
        sa.Column("outcome", sa.Text(), nullable=True),
        sa.Column("started_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("attempt_key"),
    )
    op.create_index(
        op.f("ix_translation_attempts_started_at"),
        "translation_attempts",
        ["started_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_translation_attempts_started_at"), table_name="translation_attempts")
    op.drop_table("translation_attempts")
