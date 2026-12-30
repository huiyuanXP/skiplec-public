"""add op records, voided answers and account storage quota

Revision ID: b9c0d1e2f3a4
Revises: e0a1b2c3d4e5

The Data API twin is `persistence/sql/0041_checkpoints_retention.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "b9c0d1e2f3a4"
down_revision = "e0a1b2c3d4e5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "op_records",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("workspace", sa.Text(), nullable=False),
        sa.Column("artifact_id", sa.String(length=64), nullable=False),
        sa.Column("artifact_kind", sa.String(length=128), nullable=False),
        sa.Column("artifact_key", sa.Text(), nullable=False),
        sa.Column("version_before", sa.Integer(), nullable=True),
        sa.Column("version_after", sa.Integer(), nullable=False),
        sa.Column("writer_type", sa.String(length=16), nullable=False),
        sa.Column("writer_id", sa.Text(), nullable=False),
        sa.Column("run_id", sa.Text(), nullable=True),
        sa.Column("group_id", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(
            "writer_type IN ('user', 'run', 'plugin')",
            name="op_records_writer_type_check",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_op_records_workspace_created", "op_records", ["workspace", "created_at"]
    )
    op.create_index("ix_op_records_group_id", "op_records", ["group_id"])
    op.create_index("ix_op_records_artifact_id", "op_records", ["artifact_id"])
    op.create_table(
        "workspace_migrations",
        sa.Column("workspace", sa.Text(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("migrated_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("workspace", "name"),
    )
    op.add_column("knowledge_answers", sa.Column("voided_at", sa.DateTime(), nullable=True))
    op.add_column("auth_users", sa.Column("storage_quota_bytes", sa.BigInteger(), nullable=True))


def downgrade() -> None:
    op.drop_table("workspace_migrations")
    op.drop_column("auth_users", "storage_quota_bytes")
    op.drop_column("knowledge_answers", "voided_at")
    op.drop_index("ix_op_records_artifact_id", table_name="op_records")
    op.drop_index("ix_op_records_group_id", table_name="op_records")
    op.drop_index("ix_op_records_workspace_created", table_name="op_records")
    op.drop_table("op_records")
