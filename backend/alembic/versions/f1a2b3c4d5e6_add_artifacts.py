"""add artifact index and head tables

Revision ID: f1a2b3c4d5e6
Revises: d9e0f1a2b3c4

The Data API twin is `persistence/sql/0037_artifacts.sql`.
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "f1a2b3c4d5e6"
down_revision = "d9e0f1a2b3c4"
branch_labels = None
depends_on = None

JSON_TYPE = sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql")


def upgrade() -> None:
    op.create_table(
        "artifacts",
        sa.Column("id", sa.String(length=64), nullable=False),
        sa.Column("workspace", sa.Text(), nullable=False),
        sa.Column("kind", sa.String(length=128), nullable=False),
        sa.Column("key", sa.Text(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("content_ref", JSON_TYPE, nullable=True),
        sa.Column("schema_version", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("validation_report", JSON_TYPE, nullable=True),
        sa.Column("producer", sa.Text(), nullable=True),
        sa.Column("input_lineage", JSON_TYPE, nullable=True),
        sa.Column("params_hash", sa.String(length=128), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(
            "status IN ('staged', 'accepted', 'rejected', 'superseded')",
            name="artifacts_status_check",
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("workspace", "kind", "key", "version", name="uq_artifacts_workspace_kind_key_version"),
    )
    op.create_index("ix_artifacts_workspace_kind_key", "artifacts", ["workspace", "kind", "key"])
    op.create_table(
        "artifact_heads",
        sa.Column("workspace", sa.Text(), nullable=False),
        sa.Column("kind", sa.String(length=128), nullable=False),
        sa.Column("key", sa.Text(), nullable=False),
        sa.Column("artifact_id", sa.String(length=64), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["artifact_id"], ["artifacts.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("workspace", "kind", "key"),
    )
    op.create_index("ix_artifact_heads_workspace_kind", "artifact_heads", ["workspace", "kind"])


def downgrade() -> None:
    op.drop_index("ix_artifact_heads_workspace_kind", table_name="artifact_heads")
    op.drop_table("artifact_heads")
    op.drop_index("ix_artifacts_workspace_kind_key", table_name="artifacts")
    op.drop_table("artifacts")
