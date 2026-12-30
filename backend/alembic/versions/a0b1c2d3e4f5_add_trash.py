"""Add the trash: deleted_at on note_folders and courses, and the note_trash table.

Revision ID: a0b1c2d3e4f5
Revises: e0d1c2b3a495
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "a0b1c2d3e4f5"
down_revision = "e0d1c2b3a495"
branch_labels = None
depends_on = None

SOFT_DELETE_TABLES = ("note_folders", "courses")


def upgrade():
    for table in SOFT_DELETE_TABLES:
        op.add_column(table, sa.Column("deleted_at", sa.DateTime(), nullable=True))
        op.create_index(op.f(f"ix_{table}_deleted_at"), table, ["deleted_at"], unique=False)

    op.create_table(
        "note_trash",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("task_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("deleted_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("clerk_user_id", "task_id"),
    )
    op.create_index(op.f("ix_note_trash_deleted_at"), "note_trash", ["deleted_at"], unique=False)


def downgrade():
    op.drop_index(op.f("ix_note_trash_deleted_at"), table_name="note_trash")
    op.drop_table("note_trash")
    for table in reversed(SOFT_DELETE_TABLES):
        op.drop_index(op.f(f"ix_{table}_deleted_at"), table_name=table)
        op.drop_column(table, "deleted_at")
