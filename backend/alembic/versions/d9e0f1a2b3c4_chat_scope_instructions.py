"""Store source scope and custom instructions on conversations and per-user chat instructions.

Revision ID: d9e0f1a2b3c4
Revises: f0a1b2c3d4e5

The Data API twin is `persistence/sql/0036_chat_scope_instructions.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "d9e0f1a2b3c4"
down_revision = "f0a1b2c3d4e5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "chat_conversations",
        sa.Column(
            "resource_scope",
            sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql"),
            nullable=True,
        ),
    )
    op.add_column("chat_conversations", sa.Column("custom_instruction", sa.Text(), nullable=True))
    op.create_table(
        "chat_user_instructions",
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("instruction", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id"),
    )


def downgrade() -> None:
    op.drop_table("chat_user_instructions")
    op.drop_column("chat_conversations", "custom_instruction")
    op.drop_column("chat_conversations", "resource_scope")
