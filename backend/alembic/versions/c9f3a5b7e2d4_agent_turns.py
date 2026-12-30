"""Persist Agent turns, replayable events and session token scopes."""

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

from alembic import op

revision = "c9f3a5b7e2d4"
down_revision = "b8e2c4a6d9f1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "agent_turns",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("session_id", sa.String(64), nullable=False),
        sa.Column("conversation_id", sa.String(64), sa.ForeignKey("chat_conversations.id", ondelete="CASCADE")),
        sa.Column(
            "clerk_user_id",
            sa.String(256),
            sa.ForeignKey("auth_users.clerk_user_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(32), nullable=False),
        sa.Column("provider", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("owner", sa.String(128)),
        sa.Column("lost", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("request", JSONB, nullable=False),
        sa.Column("result", JSONB),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("started_at", sa.DateTime()),
        sa.Column("heartbeat_at", sa.DateTime()),
        sa.Column("finished_at", sa.DateTime()),
        sa.CheckConstraint(
            "status IN ('queued', 'running', 'completed', 'stopped', 'failed')", name="agent_turns_status_check"
        ),
    )
    op.create_index(
        "uq_agent_turns_active_session",
        "agent_turns",
        ["session_id"],
        unique=True,
        postgresql_where=sa.text("status IN ('queued', 'running')"),
    )
    op.create_index("ix_agent_turns_lost_session", "agent_turns", ["session_id"], postgresql_where=sa.text("lost"))
    for column in ("conversation_id", "clerk_user_id", "finished_at"):
        op.create_index(f"ix_agent_turns_{column}", "agent_turns", [column])
    op.create_table(
        "agent_turn_events",
        sa.Column("turn_id", sa.String(64), sa.ForeignKey("agent_turns.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("seq", sa.Integer(), primary_key=True),
        sa.Column("event", JSONB, nullable=False),
    )
    op.add_column("access_tokens", sa.Column("workspaces", JSONB))
    op.drop_constraint("access_tokens_kind_check", "access_tokens", type_="check")
    op.create_check_constraint("access_tokens_kind_check", "access_tokens", "kind IN ('personal', 'run', 'session')")
    op.create_check_constraint(
        "access_tokens_session_check",
        "access_tokens",
        "kind <> 'session' OR (workspaces IS NOT NULL AND run_id IS NOT NULL AND expires_at IS NOT NULL)",
    )


def downgrade() -> None:
    op.execute("DELETE FROM access_tokens WHERE kind = 'session'")
    op.drop_constraint("access_tokens_session_check", "access_tokens", type_="check")
    op.drop_constraint("access_tokens_kind_check", "access_tokens", type_="check")
    op.create_check_constraint("access_tokens_kind_check", "access_tokens", "kind IN ('personal', 'run')")
    op.drop_column("access_tokens", "workspaces")
    op.drop_table("agent_turn_events")
    op.drop_table("agent_turns")
