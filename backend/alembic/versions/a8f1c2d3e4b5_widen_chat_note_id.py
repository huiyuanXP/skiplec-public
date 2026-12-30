"""widen chat conversation note identifiers

Revision ID: a8f1c2d3e4b5
Revises: b9c0d1e2f3a4

Conversation `note_id` stores `<task_id>-<file_name>`; widening the column preserves existing rows.
The column drops its btree index because a maximum-length multibyte identifier exceeds the btree
entry limit. The Data API twin `persistence/sql/0007_chat_conversations.sql` declares `note_id TEXT`
without an index.
"""

import sqlalchemy as sa

from alembic import op

revision = "a8f1c2d3e4b5"
down_revision = "b9c0d1e2f3a4"
branch_labels = None
depends_on = None

PREVIOUS_LENGTH = 64
NOTE_ID_LENGTH = 769
NOTE_ID_INDEX = "ix_chat_conversations_note_id"


def upgrade() -> None:
    op.drop_index(NOTE_ID_INDEX, table_name="chat_conversations")
    op.alter_column(
        "chat_conversations",
        "note_id",
        existing_type=sa.String(length=PREVIOUS_LENGTH),
        type_=sa.String(length=NOTE_ID_LENGTH),
        existing_nullable=True,
    )


def downgrade() -> None:
    op.alter_column(
        "chat_conversations",
        "note_id",
        existing_type=sa.String(length=NOTE_ID_LENGTH),
        type_=sa.String(length=PREVIOUS_LENGTH),
        existing_nullable=True,
    )
    op.create_index(NOTE_ID_INDEX, "chat_conversations", ["note_id"], unique=False)
