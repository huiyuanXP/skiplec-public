"""Store note scans and suggestions separately from confirmed knowledge points.

Revision ID: d7a2f8c4b1e6
Revises: d6a4f8b2c7e1
"""

import sqlalchemy as sa

from alembic import op

revision = "d7a2f8c4b1e6"
down_revision = "d6a4f8b2c7e1"
branch_labels = None
depends_on = None


def _timestamp(name: str) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP"))


def upgrade() -> None:
    op.add_column("knowledge_points", sa.Column("aliases", sa.Text, nullable=False, server_default="[]"))
    op.add_column("knowledge_points", sa.Column("source_url", sa.Text))
    op.add_column("knowledge_points", sa.Column("definition_source", sa.Text, nullable=False, server_default="user"))
    op.create_check_constraint(
        "knowledge_points_definition_source_check",
        "knowledge_points",
        "definition_source IN ('user', 'note', 'wikipedia')",
    )
    op.create_table(
        "knowledge_suggestions",
        sa.Column("id", sa.Text, primary_key=True),
        sa.Column(
            "clerk_user_id", sa.Text, sa.ForeignKey("auth_users.clerk_user_id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("term", sa.Text, nullable=False),
        sa.Column("term_key", sa.Text, nullable=False),
        sa.Column("kind", sa.Text, nullable=False),
        sa.Column("definition", sa.Text, nullable=False),
        sa.Column("aliases", sa.Text, nullable=False, server_default="[]"),
        sa.Column("source_url", sa.Text),
        sa.Column("definition_source", sa.Text, nullable=False, server_default="note"),
        sa.Column("source_task_id", sa.Text, nullable=False),
        sa.Column("state", sa.Text, nullable=False, server_default="suggested"),
        _timestamp("created_at"),
        _timestamp("updated_at"),
        sa.UniqueConstraint("clerk_user_id", "term_key", name="uq_knowledge_suggestions_user_term"),
        sa.CheckConstraint(
            "kind IN ('memory', 'concept', 'procedure', 'design')", name="knowledge_suggestions_kind_check"
        ),
        sa.CheckConstraint(
            "definition_source IN ('user', 'note', 'wikipedia')", name="knowledge_suggestions_definition_source_check"
        ),
        sa.CheckConstraint("state IN ('suggested', 'accepted', 'ignored')", name="knowledge_suggestions_state_check"),
    )
    op.create_index(
        "ix_knowledge_suggestions_user_created", "knowledge_suggestions", ["clerk_user_id", "created_at", "id"]
    )
    op.create_table(
        "knowledge_note_scans",
        sa.Column(
            "clerk_user_id", sa.Text, sa.ForeignKey("auth_users.clerk_user_id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column("task_id", sa.Text, primary_key=True),
        sa.Column("seen", sa.Text, nullable=False, server_default="{}"),
        sa.Column("meanings", sa.Text, nullable=False, server_default="{}"),
        sa.Column("pending", sa.Text),
        _timestamp("updated_at"),
    )
    op.create_table(
        "term_lookups",
        sa.Column("title_key", sa.Text, primary_key=True),
        sa.Column("language", sa.Text, primary_key=True),
        sa.Column("payload", sa.Text, nullable=False),
        _timestamp("fetched_at"),
    )


def downgrade() -> None:
    op.drop_table("term_lookups")
    op.drop_table("knowledge_note_scans")
    op.drop_table("knowledge_suggestions")
    op.drop_constraint("knowledge_points_definition_source_check", "knowledge_points", type_="check")
    for column in ("definition_source", "source_url", "aliases"):
        op.drop_column("knowledge_points", column)
