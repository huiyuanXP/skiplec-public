"""Store a like or dislike and its optional reason on assistant chat messages.

Revision ID: b7c8d9e0f1a2
Revises: a6b7c8d9e0f1

The Data API twin is `persistence/sql/0029_chat_message_feedback.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "b7c8d9e0f1a2"
down_revision = "a6b7c8d9e0f1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("chat_messages", sa.Column("feedback_rating", sa.String(8), nullable=True))
    op.add_column("chat_messages", sa.Column("feedback_reason", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("chat_messages", "feedback_reason")
    op.drop_column("chat_messages", "feedback_rating")
