"""move workbench conversation identifiers to stable note task ids

Revision ID: a24dcdf6ce93
Revises: a8f1c2d3e4b5

Storage holds both the full note inventory and the paper markers. Mark existing
keys for one authenticated scan before history, search or permanent removal.
"""

from alembic import op

revision = "a24dcdf6ce93"
down_revision = "a8f1c2d3e4b5"
branch_labels = None
depends_on = None

MIGRATE_NOTE_IDENTITY_SQL = """
UPDATE chat_conversations
SET legacy_note_state = 'pending'
WHERE legacy_note_state IS NULL
  AND (LOWER(note_id) LIKE '%.md' OR LOWER(note_id) LIKE '%.html')
  AND clerk_user_id IN (SELECT clerk_user_id FROM auth_users WHERE username <> '')
"""


def upgrade() -> None:
    op.execute("ALTER TABLE chat_conversations ADD COLUMN legacy_note_state VARCHAR(10)")
    op.execute(MIGRATE_NOTE_IDENTITY_SQL)


def downgrade() -> None:
    op.drop_column("chat_conversations", "legacy_note_state")
