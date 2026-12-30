"""Record the document that owns each legacy Chat key."""

from alembic import op

revision = "d76eac50b913"
down_revision = "c56a97d48b23"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE chat_note_conflicts ADD COLUMN owner VARCHAR(64)")


def downgrade() -> None:
    # Every recorded key stays blocked when the older schema cannot verify its owner.
    op.drop_column("chat_note_conflicts", "owner")
