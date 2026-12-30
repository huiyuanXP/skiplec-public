"""add note shares

Revision ID: c3d4e5f6a7b8
Revises: b2c3d4e5f6a7
Create Date: 2026-04-02 00:00:00.000000
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "c3d4e5f6a7b8"
down_revision = "b2c3d4e5f6a7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("task_jobs", sa.Column("shared_source_task_id", sa.String(length=128), nullable=True))
    op.create_index(op.f("ix_task_jobs_shared_source_task_id"), "task_jobs", ["shared_source_task_id"], unique=False)

    op.create_table(
        "note_shares",
        sa.Column("source_task_id", sa.String(length=128), nullable=False),
        sa.Column("owner_clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["owner_clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("source_task_id"),
    )
    op.create_index(op.f("ix_note_shares_source_task_id"), "note_shares", ["source_task_id"], unique=False)
    op.create_index(op.f("ix_note_shares_owner_clerk_user_id"), "note_shares", ["owner_clerk_user_id"], unique=False)
    op.create_index(op.f("ix_note_shares_is_active"), "note_shares", ["is_active"], unique=False)
    op.create_index(op.f("ix_note_shares_expires_at"), "note_shares", ["expires_at"], unique=False)
    op.create_index(
        "ix_note_shares_owner_active",
        "note_shares",
        ["owner_clerk_user_id", "is_active"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_note_shares_owner_active", table_name="note_shares")
    op.drop_index(op.f("ix_note_shares_expires_at"), table_name="note_shares")
    op.drop_index(op.f("ix_note_shares_is_active"), table_name="note_shares")
    op.drop_index(op.f("ix_note_shares_owner_clerk_user_id"), table_name="note_shares")
    op.drop_index(op.f("ix_note_shares_source_task_id"), table_name="note_shares")
    op.drop_table("note_shares")

    op.drop_index(op.f("ix_task_jobs_shared_source_task_id"), table_name="task_jobs")
    op.drop_column("task_jobs", "shared_source_task_id")
