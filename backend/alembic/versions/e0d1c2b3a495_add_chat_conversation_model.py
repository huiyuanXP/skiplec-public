"""add the selected chat model to chat conversations

Revision ID: e0d1c2b3a495
Revises: a8b9c0d1e2f3

The Data API twin is `persistence/sql/0017_chat_conversation_model.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "e0d1c2b3a495"
down_revision = "a8b9c0d1e2f3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("chat_conversations", sa.Column("model", sa.String(length=256), nullable=True))


def downgrade() -> None:
    op.drop_column("chat_conversations", "model")
