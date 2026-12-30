"""add knowledge points and answer evidence

Revision ID: d0e1f2a3b4c5
Revises: c9d0e1f2a3b4
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "d0e1f2a3b4c5"
down_revision = "c9d0e1f2a3b4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "knowledge_points",
        sa.Column("id", sa.String(), nullable=False),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("term", sa.String(length=256), nullable=False),
        sa.Column("term_key", sa.String(length=1024), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False, server_default="concept"),
        sa.Column("definition", sa.Text(), nullable=False, server_default=""),
        sa.Column("mastery", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("mastery_source", sa.String(length=16), nullable=False, server_default="computed"),
        sa.Column("reset_at", sa.DateTime(), nullable=True),
        sa.Column("review_step", sa.Integer(), nullable=False, server_default="-1"),
        sa.Column("next_review_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("clerk_user_id", "term_key", name="uq_knowledge_points_user_term"),
        sa.CheckConstraint("length(trim(term)) BETWEEN 1 AND 256", name="knowledge_points_term_check"),
        sa.CheckConstraint("length(term_key) BETWEEN 1 AND 1024", name="knowledge_points_term_key_check"),
        sa.CheckConstraint(
            "kind IN ('memory', 'concept', 'procedure', 'design')", name="knowledge_points_kind_check"
        ),
        sa.CheckConstraint("length(definition) <= 2000", name="knowledge_points_definition_check"),
        sa.CheckConstraint("mastery BETWEEN 0 AND 100", name="knowledge_points_mastery_check"),
        sa.CheckConstraint(
            "mastery_source IN ('computed', 'manual')", name="knowledge_points_mastery_source_check"
        ),
    )
    op.create_index(op.f("ix_knowledge_points_clerk_user_id"), "knowledge_points", ["clerk_user_id"], unique=False)

    op.create_table(
        "knowledge_answers",
        sa.Column("id", sa.String(), nullable=False),
        sa.Column("point_id", sa.String(), nullable=False),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("question_type", sa.String(length=16), nullable=False),
        sa.Column("stem", sa.Text(), nullable=False),
        sa.Column("expected_answer", sa.Text(), nullable=False),
        sa.Column("user_answer", sa.Text(), nullable=False),
        sa.Column("correct", sa.Boolean(), nullable=False),
        sa.Column("grade", sa.String(length=16), nullable=False),
        sa.Column("error_cause", sa.String(length=32), nullable=True),
        sa.Column("task_id", sa.String(length=256), nullable=True),
        sa.Column("source_sentence", sa.Text(), nullable=True),
        sa.Column("source_start", sa.Integer(), nullable=True),
        sa.Column("source_end", sa.Integer(), nullable=True),
        sa.Column("fingerprint", sa.String(length=64), nullable=False),
        sa.Column("answered_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.ForeignKeyConstraint(["point_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint(
            "question_type IN ('choice', 'numeric', 'open')", name="knowledge_answers_question_type_check"
        ),
        sa.CheckConstraint(
            "grade IN ('again', 'hard', 'good', 'easy')", name="knowledge_answers_grade_check"
        ),
        sa.CheckConstraint(
            "error_cause IS NULL OR error_cause IN "
            "('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')",
            name="knowledge_answers_error_cause_check",
        ),
        sa.CheckConstraint(
            "error_cause IS NULL OR NOT correct", name="ck_knowledge_answers_cause_only_when_wrong"
        ),
    )
    op.create_index(op.f("ix_knowledge_answers_clerk_user_id"), "knowledge_answers", ["clerk_user_id"], unique=False)
    op.create_index(
        "ix_knowledge_answers_point_answered",
        "knowledge_answers",
        ["point_id", "answered_at"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_knowledge_answers_point_answered", table_name="knowledge_answers")
    op.drop_index(op.f("ix_knowledge_answers_clerk_user_id"), table_name="knowledge_answers")
    op.drop_table("knowledge_answers")

    op.drop_index(op.f("ix_knowledge_points_clerk_user_id"), table_name="knowledge_points")
    op.drop_table("knowledge_points")
