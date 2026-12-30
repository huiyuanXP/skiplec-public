"""add knowledge reviews and imported card columns

Revision ID: d1e2f3a4b5c6
Revises: c8d9e0f1a2b3

The Data API twin is `persistence/sql/0032_knowledge_reviews_and_import.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "d1e2f3a4b5c6"
down_revision = "c8d9e0f1a2b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("knowledge_points", sa.Column("course_id", sa.String(length=256), nullable=True))
    op.add_column(
        "knowledge_points",
        sa.Column("tags", sa.Text(), nullable=False, server_default=""),
    )
    op.create_check_constraint(
        "knowledge_points_tags_check", "knowledge_points", "length(tags) <= 512"
    )
    op.create_index(
        "ix_knowledge_points_clerk_user_course",
        "knowledge_points",
        ["clerk_user_id", "course_id"],
        unique=False,
    )
    op.create_table(
        "knowledge_reviews",
        sa.Column("id", sa.String(), nullable=False),
        sa.Column("point_id", sa.String(), nullable=True),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("grade", sa.String(length=16), nullable=False),
        sa.Column("reviewed_at", sa.DateTime(), nullable=False),
        sa.Column("review_step", sa.Integer(), nullable=False),
        sa.Column("next_review_at", sa.DateTime(), nullable=True),
        sa.Column("was_new", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.ForeignKeyConstraint(["point_id"], ["knowledge_points.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "grade IN ('again', 'hard', 'good', 'easy')", name="knowledge_reviews_grade_check"
        ),
        sa.CheckConstraint("review_step >= 0", name="knowledge_reviews_step_check"),
    )
    op.create_index(
        "ix_knowledge_reviews_clerk_user_reviewed",
        "knowledge_reviews",
        ["clerk_user_id", "reviewed_at"],
        unique=False,
    )
    op.create_index("ix_knowledge_reviews_point_id", "knowledge_reviews", ["point_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_knowledge_reviews_point_id", table_name="knowledge_reviews")
    op.drop_index("ix_knowledge_reviews_clerk_user_reviewed", table_name="knowledge_reviews")
    op.drop_table("knowledge_reviews")
    op.drop_index("ix_knowledge_points_clerk_user_course", table_name="knowledge_points")
    op.drop_constraint("knowledge_points_tags_check", "knowledge_points", type_="check")
    op.drop_column("knowledge_points", "tags")
    op.drop_column("knowledge_points", "course_id")
