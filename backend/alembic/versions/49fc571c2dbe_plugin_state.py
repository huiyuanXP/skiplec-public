"""Store per-user plugin settings and pending lifecycle events.

Revision ID: 49fc571c2dbe
Revises: d7f3b9e5a2c4

The Data API twin is `persistence/sql/0070_plugin_state.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "49fc571c2dbe"
down_revision = "d7f3b9e5a2c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "plugin_settings",
        sa.Column("clerk_user_id", sa.Text(), nullable=False),
        sa.Column("plugin_id", sa.String(64), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id", "plugin_id"),
    )
    op.create_table(
        "plugin_events",
        sa.Column("id", sa.BigInteger(), primary_key=True),
        sa.Column("clerk_user_id", sa.Text(), nullable=False),
        sa.Column("plugin_id", sa.String(64), nullable=False),
        sa.Column("event", sa.String(32), nullable=False),
        sa.Column("payload", JSONB, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("next_attempt_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("failed_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_plugin_events_plugin_user_id", "plugin_events", ["plugin_id", "clerk_user_id", "id"])
    op.create_index(
        "ix_plugin_events_next_attempt_at",
        "plugin_events",
        ["next_attempt_at"],
        postgresql_where=sa.text("failed_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_plugin_events_next_attempt_at", table_name="plugin_events")
    op.drop_index("ix_plugin_events_plugin_user_id", table_name="plugin_events")
    op.drop_table("plugin_events")
    op.drop_table("plugin_settings")
