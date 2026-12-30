"""Backfill question void times and spell stored numeric keys' exponents explicitly.

Revision ID: c8e4d7b2a5f9
Revises: b4d8f2a6c1e3

Keys stored by the old parser lost superscripts, so `2×103 m` meant 2×10³ m;
the rewrite marks the power with `^` so the strict parser reads the value.
The Data API twin is `persistence/sql/0063_quiz_voided_at.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "c8e4d7b2a5f9"
down_revision = "b4d8f2a6c1e3"
branch_labels = None
depends_on = None

_NUMERIC_KEY_PATTERN = (
    r"^([+-]?\s*(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)"
    r"\s*[x×*]\s*10)\s*\{?\s*([+-]?[0-9]+)(?:\s*\})?"
)


def upgrade() -> None:
    op.add_column("quiz_questions", sa.Column("voided_at", sa.DateTime(), nullable=True))
    op.execute("""
        UPDATE quiz_questions AS q
        SET voided_at = a.voided_at
        FROM knowledge_answers AS a
        WHERE q.answer_id = a.id AND q.clerk_user_id = a.clerk_user_id
          AND a.voided_at IS NOT NULL
    """)
    op.execute(
        f"""
        UPDATE quiz_questions
        SET expected_answer = regexp_replace(expected_answer, '{_NUMERIC_KEY_PATTERN}', '\\1^\\2')
        WHERE question_type = 'numeric'
        """
    )


def downgrade() -> None:
    op.drop_column("quiz_questions", "voided_at")
