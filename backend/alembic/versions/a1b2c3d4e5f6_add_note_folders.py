"""add note_folders table and folder_id to task_jobs

Revision ID: a1b2c3d4e5f6
Revises: 6df9d90fba34
Create Date: 2026-03-29 00:00:00.000000

"""
from collections.abc import Sequence

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a1b2c3d4e5f6"
down_revision: str | None = "6df9d90fba34"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Create note_folders table
    op.create_table(
        "note_folders",
        sa.Column("id", sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("name", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("is_collapsed", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_note_folders_clerk_user_id"), "note_folders", ["clerk_user_id"], unique=False)
    op.create_index(op.f("ix_note_folders_created_at"), "note_folders", ["created_at"], unique=False)
    op.create_index(op.f("ix_note_folders_updated_at"), "note_folders", ["updated_at"], unique=False)
    op.create_index("ix_note_folders_clerk_user_sort", "note_folders", ["clerk_user_id", "sort_order"], unique=False)

    # Add folder_id column to task_jobs
    op.add_column("task_jobs", sa.Column("folder_id", sa.String(length=256), nullable=True))
    op.create_index(op.f("ix_task_jobs_folder_id"), "task_jobs", ["folder_id"], unique=False)
    op.create_foreign_key(
        "fk_task_jobs_folder_id",
        "task_jobs",
        "note_folders",
        ["folder_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint("fk_task_jobs_folder_id", "task_jobs", type_="foreignkey")
    op.drop_index(op.f("ix_task_jobs_folder_id"), table_name="task_jobs")
    op.drop_column("task_jobs", "folder_id")

    op.drop_index("ix_note_folders_clerk_user_sort", table_name="note_folders")
    op.drop_index(op.f("ix_note_folders_updated_at"), table_name="note_folders")
    op.drop_index(op.f("ix_note_folders_created_at"), table_name="note_folders")
    op.drop_index(op.f("ix_note_folders_clerk_user_id"), table_name="note_folders")
    op.drop_table("note_folders")
