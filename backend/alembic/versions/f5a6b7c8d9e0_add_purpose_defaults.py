"""add per-purpose default model settings

Revision ID: f5a6b7c8d9e0
Revises: e4f5a6b7c8d9

The Data API twin is `persistence/sql/0026_purpose_defaults.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "f5a6b7c8d9e0"
down_revision = "e4f5a6b7c8d9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "purpose_defaults",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("purpose", sqlmodel.sql.sqltypes.AutoString(length=32), nullable=False),
        sa.Column("provider_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("model", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id", "purpose"),
    )


def downgrade() -> None:
    op.drop_table("purpose_defaults")
