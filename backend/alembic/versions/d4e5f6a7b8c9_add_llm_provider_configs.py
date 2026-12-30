"""add llm provider configs

Revision ID: d4e5f6a7b8c9
Revises: c3d4e5f6a7b8
Create Date: 2026-06-16 00:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
import sqlmodel  # noqa: F401
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "d4e5f6a7b8c9"
down_revision: str | None = "c3d4e5f6a7b8"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "llm_provider_configs",
        sa.Column("id", sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("provider_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("display_name", sqlmodel.sql.sqltypes.AutoString(length=128), nullable=False),
        sa.Column("driver", sqlmodel.sql.sqltypes.AutoString(length=32), nullable=False),
        sa.Column("base_url", sqlmodel.sql.sqltypes.AutoString(length=512), nullable=False),
        sa.Column("api_key", sa.Text(), nullable=False),
        sa.Column("default_model", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("model_ids", sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql"), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_llm_provider_configs_clerk_user_id"), "llm_provider_configs", ["clerk_user_id"], unique=False)
    op.create_index(op.f("ix_llm_provider_configs_created_at"), "llm_provider_configs", ["created_at"], unique=False)
    op.create_index(op.f("ix_llm_provider_configs_is_active"), "llm_provider_configs", ["is_active"], unique=False)
    op.create_index(op.f("ix_llm_provider_configs_updated_at"), "llm_provider_configs", ["updated_at"], unique=False)
    op.create_index(
        "ix_llm_provider_configs_user_active",
        "llm_provider_configs",
        ["clerk_user_id", "is_active"],
        unique=False,
    )
    op.create_index(
        "ix_llm_provider_configs_user_provider",
        "llm_provider_configs",
        ["clerk_user_id", "provider_id"],
        unique=True,
    )


def downgrade() -> None:
    op.drop_index("ix_llm_provider_configs_user_provider", table_name="llm_provider_configs")
    op.drop_index("ix_llm_provider_configs_user_active", table_name="llm_provider_configs")
    op.drop_index(op.f("ix_llm_provider_configs_updated_at"), table_name="llm_provider_configs")
    op.drop_index(op.f("ix_llm_provider_configs_is_active"), table_name="llm_provider_configs")
    op.drop_index(op.f("ix_llm_provider_configs_created_at"), table_name="llm_provider_configs")
    op.drop_index(op.f("ix_llm_provider_configs_clerk_user_id"), table_name="llm_provider_configs")
    op.drop_table("llm_provider_configs")
