"""add knowledge point prerequisite edges

Revision ID: e1f2a3b4c5d6
Revises: d0e1f2a3b4c5
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "e1f2a3b4c5d6"
down_revision = "d0e1f2a3b4c5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "knowledge_point_prerequisites",
        sa.Column("point_id", sa.String(), nullable=False),
        sa.Column("prerequisite_id", sa.String(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["point_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["prerequisite_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("point_id", "prerequisite_id"),
        sa.CheckConstraint("point_id <> prerequisite_id", name="ck_knowledge_point_prerequisites_no_self_loop"),
    )
    op.create_index(
        op.f("ix_knowledge_point_prerequisites_prerequisite_id"),
        "knowledge_point_prerequisites",
        ["prerequisite_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index(
        op.f("ix_knowledge_point_prerequisites_prerequisite_id"), table_name="knowledge_point_prerequisites"
    )
    op.drop_table("knowledge_point_prerequisites")
