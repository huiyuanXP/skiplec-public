"""add paid replies

Revision ID: e9f1c3a5b7d2
Revises: d7a2f8c4b1e6

The Data API twin is `persistence/sql/0059_paid_replies.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "e9f1c3a5b7d2"
down_revision = "d7a2f8c4b1e6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "paid_replies",
        sa.Column("attempt_key", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("fingerprint", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("reply", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("attempt_key", "fingerprint"),
    )
    op.create_index(
        op.f("ix_paid_replies_created_at"),
        "paid_replies",
        ["created_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_paid_replies_created_at"), table_name="paid_replies")
    op.drop_table("paid_replies")
