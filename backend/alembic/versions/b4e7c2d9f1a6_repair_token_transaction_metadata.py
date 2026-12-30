"""Repair the token transaction metadata column and reservation index.

Revision ID: b4e7c2d9f1a6
Revises: f3b8d1a6c270

Early builds of e0a1b2c3d4e5 omitted `token_transactions.metadata` and
`ix_token_transactions_gateway_compat_reserve_created_at`. Databases upgraded
through those builds are already at head, so this revision adds both objects
when missing and leaves complete databases unchanged.
"""

from alembic import op

revision = "b4e7c2d9f1a6"
down_revision = "f3b8d1a6c270"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE token_transactions ADD COLUMN IF NOT EXISTS metadata JSONB")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_token_transactions_gateway_compat_reserve_created_at "
        "ON token_transactions (created_at) "
        "WHERE transaction_type = 'gateway_compat_reserve'"
    )


def downgrade() -> None:
    # e0a1b2c3d4e5 owns both objects and drops them in its downgrade.
    pass
