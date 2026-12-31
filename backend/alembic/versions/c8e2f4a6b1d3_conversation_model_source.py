"""Store a conversation's model source and thinking effort.

Revision ID: c8e2f4a6b1d3
Revises: b6e2c4d8f1a3

The Data API twin is `persistence/sql/0067_conversation_model_source.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "c8e2f4a6b1d3"
down_revision = "b6e2c4d8f1a3"
branch_labels = None
depends_on = None

_BACKFILL_FROM_MESSAGE = """
UPDATE chat_conversations AS c
SET provider = (
    SELECT m.provider
    FROM chat_messages AS m
    WHERE m.conversation_id = c.id
      AND m.clerk_user_id = c.clerk_user_id
      AND m.model = c.model
      AND m.provider IS NOT NULL
      AND m.provider <> ''
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
)
WHERE c.provider IS NULL
  AND c.model IS NOT NULL
  AND c.model <> ''
"""

_BACKFILL_FROM_ENDPOINT = """
UPDATE chat_conversations AS c
SET provider = (
    SELECT p.provider_id
    FROM llm_provider_configs AS p
    WHERE p.clerk_user_id = c.clerk_user_id
      AND p.deleted_at IS NULL
      AND p.model_ids IS NOT NULL
      AND jsonb_typeof(p.model_ids) = 'array'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(p.model_ids) AS listed(model_id)
          WHERE listed.model_id = c.model
      )
    ORDER BY p.is_active DESC,
             (p.sort_order IS NULL),
             COALESCE(p.sort_order, 0),
             p.created_at,
             p.id
    LIMIT 1
)
WHERE c.provider IS NULL
  AND c.model IS NOT NULL
  AND c.model <> ''
"""


def upgrade() -> None:
    op.add_column(
        "chat_conversations",
        sa.Column("provider", sqlmodel.sql.sqltypes.AutoString(length=128), nullable=True),
    )
    op.add_column(
        "chat_conversations",
        sa.Column("thinking", sqlmodel.sql.sqltypes.AutoString(length=32), nullable=True),
    )
    op.alter_column(
        "chat_messages",
        "provider",
        existing_type=sqlmodel.sql.sqltypes.AutoString(length=32),
        type_=sqlmodel.sql.sqltypes.AutoString(length=128),
        existing_nullable=True,
    )
    op.execute(sa.text(_BACKFILL_FROM_MESSAGE))
    op.execute(sa.text(_BACKFILL_FROM_ENDPOINT))


def downgrade() -> None:
    op.drop_column("chat_conversations", "thinking")
    op.drop_column("chat_conversations", "provider")
