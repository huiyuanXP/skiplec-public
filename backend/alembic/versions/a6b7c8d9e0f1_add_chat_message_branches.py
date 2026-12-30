"""Give chat messages a parent so regenerated and edited turns branch.

Revision ID: a6b7c8d9e0f1
Revises: a9b8c7d6e5f4

The Data API twin is `persistence/sql/0028_chat_message_branches.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "a6b7c8d9e0f1"
down_revision = "a9b8c7d6e5f4"
branch_labels = None
depends_on = None

LINEAR_CHAIN_BACKFILL = """
WITH predecessor AS (
    SELECT id, LAG(id) OVER (PARTITION BY conversation_id ORDER BY created_at ASC, id ASC) AS previous_id
    FROM chat_messages
)
UPDATE chat_messages AS message
SET parent_id = predecessor.previous_id
FROM predecessor
WHERE message.id = predecessor.id
  AND message.parent_id IS NULL
  AND predecessor.previous_id IS NOT NULL
"""


def upgrade() -> None:
    op.add_column("chat_messages", sa.Column("parent_id", sa.String(64), nullable=True))
    op.create_index("ix_chat_messages_conv_parent", "chat_messages", ["conversation_id", "parent_id"])
    op.execute(LINEAR_CHAIN_BACKFILL)


def downgrade() -> None:
    op.drop_index("ix_chat_messages_conv_parent", table_name="chat_messages")
    op.drop_column("chat_messages", "parent_id")
