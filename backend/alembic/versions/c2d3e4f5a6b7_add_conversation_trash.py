"""Track soft-deleted chat conversations.

Revision ID: c2d3e4f5a6b7
Revises: b1c2d3e4f506

The Data API twin is `persistence/sql/0023_chat_conversation_trash.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "c2d3e4f5a6b7"
down_revision = "b1c2d3e4f506"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("chat_conversations", sa.Column("deleted_at", sa.DateTime(), nullable=True))
    op.create_index(
        "ix_chat_conversations_deleted_at",
        "chat_conversations",
        ["deleted_at"],
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_chat_conversations_deleted_at", table_name="chat_conversations")
    op.drop_column("chat_conversations", "deleted_at")
