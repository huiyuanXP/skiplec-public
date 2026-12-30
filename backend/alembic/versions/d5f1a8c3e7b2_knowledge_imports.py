"""Add card import receipts.

Revision ID: d5f1a8c3e7b2
Revises: c8e4d7b2a5f9

The Data API twin is `persistence/sql/0064_knowledge_imports.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "d5f1a8c3e7b2"
down_revision = "c8e4d7b2a5f9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "knowledge_imports",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("import_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("request_digest", sa.Text(), nullable=False),
        sa.Column("result", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id", "import_id"),
    )


def downgrade() -> None:
    op.drop_table("knowledge_imports")
