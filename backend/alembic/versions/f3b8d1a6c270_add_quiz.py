"""add end-of-chapter quiz sets and questions

Revision ID: f3b8d1a6c270
Revises: f7c2a9d4b1e8

The Data API twin is `persistence/sql/0048_quiz.sql`.
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "f3b8d1a6c270"
down_revision = "f7c2a9d4b1e8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "quiz_sets",
        sa.Column("id", sa.String(), nullable=False),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("task_id", sa.String(length=256), nullable=False),
        sa.Column("chapter_index", sa.Integer(), nullable=True),
        sa.Column("chapter_title", sa.Text(), nullable=False),
        sa.Column("chapter_digest", sa.Text(), nullable=False),
        sa.Column("placed_title", sa.Text(), nullable=False),
        sa.Column("placed_digest", sa.Text(), nullable=False),
        sa.Column("placed_outline", sa.Text(), nullable=False),
        sa.Column("example", sa.Text(), nullable=True),
        sa.Column("dropped", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint("chapter_index IS NULL OR chapter_index >= 0", name="quiz_sets_chapter_index_check"),
        sa.CheckConstraint("dropped >= 0", name="quiz_sets_dropped_check"),
    )
    op.create_index("ix_quiz_sets_clerk_user_task", "quiz_sets", ["clerk_user_id", "task_id"], unique=False)

    op.create_table(
        "quiz_questions",
        sa.Column("id", sa.String(), nullable=False),
        sa.Column("set_id", sa.String(), nullable=False),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("task_id", sa.String(length=256), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("stage", sa.String(length=16), nullable=False),
        sa.Column("question_type", sa.String(length=16), nullable=False),
        sa.Column("stem", sa.Text(), nullable=False),
        sa.Column("options", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("expected_answer", sa.Text(), nullable=False),
        sa.Column("decimals", sa.Integer(), nullable=True),
        sa.Column("tolerance", sa.Text(), nullable=True),
        sa.Column("explanation", sa.Text(), nullable=False),
        sa.Column("key_points", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("source_sentence", sa.Text(), nullable=False),
        sa.Column("source_start", sa.Integer(), nullable=False),
        sa.Column("source_end", sa.Integer(), nullable=False),
        sa.Column("point_id", sa.String(), nullable=True),
        sa.Column("answered_at", sa.DateTime(), nullable=True),
        sa.Column("revealed_at", sa.DateTime(), nullable=True),
        sa.Column("user_answer", sa.Text(), nullable=True),
        sa.Column("correct", sa.Boolean(), nullable=True),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("error_cause", sa.String(length=32), nullable=True),
        sa.Column("feedback", sa.Text(), nullable=False, server_default=""),
        sa.Column("answer_id", sa.String(), nullable=True),
        sa.ForeignKeyConstraint(["set_id"], ["quiz_sets.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.ForeignKeyConstraint(["point_id"], ["knowledge_points.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["answer_id"], ["knowledge_answers.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.CheckConstraint("stage IN ('completion', 'variation')", name="quiz_questions_stage_check"),
        sa.CheckConstraint(
            "question_type IN ('choice', 'numeric', 'open')", name="quiz_questions_question_type_check"
        ),
        sa.CheckConstraint(
            "error_cause IS NULL OR error_cause IN "
            "('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')",
            name="quiz_questions_error_cause_check",
        ),
        sa.CheckConstraint(
            "error_cause IS NULL OR (correct IS NOT NULL AND NOT correct)",
            name="ck_quiz_questions_cause_only_when_wrong",
        ),
        sa.CheckConstraint("answered_at IS NULL OR revealed_at IS NULL", name="ck_quiz_questions_closed_once"),
        sa.CheckConstraint(
            "answered_at IS NULL OR (user_answer IS NOT NULL AND correct IS NOT NULL)",
            name="ck_quiz_questions_answer_complete",
        ),
    )
    op.create_index(op.f("ix_quiz_questions_set_id"), "quiz_questions", ["set_id"], unique=False)
    op.create_index(op.f("ix_quiz_questions_point_id"), "quiz_questions", ["point_id"], unique=False)


def downgrade() -> None:
    op.drop_index(op.f("ix_quiz_questions_point_id"), table_name="quiz_questions")
    op.drop_index(op.f("ix_quiz_questions_set_id"), table_name="quiz_questions")
    op.drop_table("quiz_questions")

    op.drop_index("ix_quiz_sets_clerk_user_task", table_name="quiz_sets")
    op.drop_table("quiz_sets")
