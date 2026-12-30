"""Remember ambiguous Chat keys independently of note and conversation retention."""

from alembic import op

revision = "b35e8710df72"
down_revision = "a24dcdf6ce93"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE chat_note_conflicts (
            clerk_user_id VARCHAR(256) NOT NULL,
            fingerprint VARCHAR(64) NOT NULL,
            PRIMARY KEY (clerk_user_id, fingerprint)
        )
    """)

    # An old tab could have written file keys after the original pending set was captured.
    op.execute("""
        UPDATE chat_conversations SET legacy_note_state = 'pending'
        WHERE legacy_note_state IS NULL
          AND (LOWER(note_id) LIKE '%.md' OR LOWER(note_id) LIKE '%.html')
          AND clerk_user_id IN (SELECT clerk_user_id FROM auth_users WHERE username <> '')
    """)


def downgrade() -> None:
    op.drop_table("chat_note_conflicts")
