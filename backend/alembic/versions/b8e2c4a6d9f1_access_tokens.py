"""Store MCP access token digests and authorizations."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "b8e2c4a6d9f1"
down_revision = "a7d9e1f3b5c8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "access_tokens",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column(
            "clerk_user_id",
            sa.String(256),
            sa.ForeignKey("auth_users.clerk_user_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("scopes", sa.JSON().with_variant(JSONB, "postgresql"), nullable=False),
        sa.Column("write_tier", sa.String(16), nullable=False),
        sa.Column("workspace", sa.String(1024)),
        sa.Column("run_id", sa.String(64)),
        sa.Column("execution_id", sa.String(64)),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("expires_at", sa.DateTime()),
        sa.Column("last_used_at", sa.DateTime()),
        sa.Column("revoked_at", sa.DateTime()),
        sa.CheckConstraint("kind IN ('personal', 'run')", name="access_tokens_kind_check"),
        sa.CheckConstraint("write_tier IN ('read', 'propose', 'auto')", name="access_tokens_write_tier_check"),
        sa.CheckConstraint(
            "kind <> 'run' OR (workspace IS NOT NULL AND run_id IS NOT NULL "
            "AND execution_id IS NOT NULL AND expires_at IS NOT NULL)",
            name="access_tokens_run_check",
        ),
    )
    op.create_index("ix_access_tokens_clerk_user_id", "access_tokens", ["clerk_user_id"])


def downgrade() -> None:
    op.drop_table("access_tokens")
