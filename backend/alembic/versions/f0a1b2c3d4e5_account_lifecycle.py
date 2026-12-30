"""Self-service account deletion grace period and data-export downloads.

Revision ID: f0a1b2c3d4e5
Revises: e2f3a4b5c6d7

The Data API twin is `persistence/sql/0035_account_lifecycle.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "f0a1b2c3d4e5"
down_revision = "e2f3a4b5c6d7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("auth_users", sa.Column("deletion_requested_at", sa.DateTime(), nullable=True))
    op.add_column("auth_users", sa.Column("deletion_purge_after", sa.DateTime(), nullable=True))
    op.add_column(
        "auth_users",
        sa.Column("session_version", sa.Integer(), nullable=False, server_default="0"),
    )
    op.create_index("ix_auth_users_deletion_requested_at", "auth_users", ["deletion_requested_at"])
    op.create_index("ix_auth_users_deletion_purge_after", "auth_users", ["deletion_purge_after"])

    op.create_table(
        "account_exports",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("task_id", sa.String(64), nullable=False),
        sa.Column("clerk_user_id", sa.String(256), nullable=False),
        sa.Column("issuer", sa.String(512), nullable=False, server_default=""),
        sa.Column("username", sa.String(64), nullable=False),
        sa.Column("file_name", sa.String(256), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("manifest_version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("counts", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("completed_at", sa.DateTime(), nullable=True),
        sa.Column("expires_at", sa.DateTime(), nullable=True),
        sa.Column("download_token_hash", sa.String(64), nullable=True),
        sa.Column("download_token_expires_at", sa.DateTime(), nullable=True),
        sa.Column("downloaded_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
    )
    op.create_index("ix_account_exports_task_id", "account_exports", ["task_id"], unique=True)
    op.create_index("ix_account_exports_clerk_user_id", "account_exports", ["clerk_user_id"])
    op.create_index("ix_account_exports_created_at", "account_exports", ["created_at"])
    op.create_index("ix_account_exports_expires_at", "account_exports", ["expires_at"])
    op.create_index(
        "ix_account_exports_user_created",
        "account_exports",
        ["clerk_user_id", sa.text("created_at DESC")],
    )


def downgrade() -> None:
    op.drop_index("ix_account_exports_user_created", table_name="account_exports")
    op.drop_index("ix_account_exports_expires_at", table_name="account_exports")
    op.drop_index("ix_account_exports_created_at", table_name="account_exports")
    op.drop_index("ix_account_exports_clerk_user_id", table_name="account_exports")
    op.drop_index("ix_account_exports_task_id", table_name="account_exports")
    op.drop_table("account_exports")
    op.drop_index("ix_auth_users_deletion_purge_after", table_name="auth_users")
    op.drop_index("ix_auth_users_deletion_requested_at", table_name="auth_users")
    op.drop_column("auth_users", "session_version")
    op.drop_column("auth_users", "deletion_purge_after")
    op.drop_column("auth_users", "deletion_requested_at")
