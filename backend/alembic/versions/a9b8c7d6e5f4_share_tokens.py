"""Issue public share tokens and track visits.

Revision ID: a9b8c7d6e5f4
Revises: f5a6b7c8d9e0

The Data API twin is `persistence/sql/0027_share_tokens.sql`.
"""

from alembic import op

revision = "a9b8c7d6e5f4"
down_revision = "f5a6b7c8d9e0"


def upgrade() -> None:
    op.execute("""
ALTER TABLE note_shares
    ADD COLUMN IF NOT EXISTS token VARCHAR(64),
    ADD COLUMN IF NOT EXISTS visit_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_visited_at TIMESTAMP;
""")
    op.execute("""
UPDATE note_shares SET token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
WHERE token IS NULL;
""")
    op.execute("""
ALTER TABLE note_shares ALTER COLUMN token SET NOT NULL;
""")
    op.execute("""
CREATE UNIQUE INDEX IF NOT EXISTS ix_note_shares_token ON note_shares(token);
""")


def downgrade() -> None:
    for column in ("token", "visit_count", "last_visited_at"):
        op.drop_column("note_shares", column)
