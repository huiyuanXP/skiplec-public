"""Classify conversation keys from before PaperReader had its own namespace."""

from alembic import op

revision = "c56a97d48b23"
down_revision = "b35e8710df72"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Both bare paper ids and full filenames were valid client inputs.
    op.execute("""
        UPDATE chat_conversations SET legacy_note_state = 'pending'
        WHERE legacy_note_state IS NULL AND note_id IS NOT NULL
          AND clerk_user_id IN (SELECT clerk_user_id FROM auth_users WHERE username <> '')
    """)


def downgrade() -> None:
    """Keep canonical keys and evidence for ambiguous histories intact."""
