"""Store knowledge-point relations, taking over the prerequisite edges.

Revision ID: a3d5e7f9b1c2
Revises: d76eac50b913
"""

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision = "a3d5e7f9b1c2"
down_revision = "d76eac50b913"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Held until the commit, so an edge saved while this runs is copied or fails, never lost.
    op.execute("LOCK TABLE knowledge_point_prerequisites IN ACCESS EXCLUSIVE MODE")
    op.create_table(
        "knowledge_relations",
        sa.Column("from_id", sa.String(), nullable=False),
        sa.Column("to_id", sa.String(), nullable=False),
        sa.Column("kind", sa.String(), nullable=False),
        sa.Column("state", sa.String(), nullable=False),
        sa.Column("source", sa.String(), nullable=False),
        sa.Column("confidence", sa.Integer(), nullable=True),
        sa.Column("quote", sa.Text(), nullable=True),
        sa.Column("quote_task_id", sa.String(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["from_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["to_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("from_id", "to_id", "kind"),
        sa.CheckConstraint("from_id <> to_id", name="ck_knowledge_relations_no_self_loop"),
        sa.CheckConstraint("kind IN ('prerequisite', 'contains', 'similar')", name="ck_knowledge_relations_kind"),
        sa.CheckConstraint("state IN ('suggested', 'accepted', 'rejected')", name="ck_knowledge_relations_state"),
        sa.CheckConstraint("source IN ('manual', 'model')", name="ck_knowledge_relations_source"),
        # `similar` is ordered by code point, as the application compares.
        sa.CheckConstraint(
            "kind <> 'similar' OR from_id < to_id COLLATE \"C\"", name="ck_knowledge_relations_similar_order"
        ),
        sa.CheckConstraint("confidence BETWEEN 0 AND 100", name="ck_knowledge_relations_confidence"),
        sa.CheckConstraint("length(quote) BETWEEN 1 AND 500", name="ck_knowledge_relations_quote"),
        sa.CheckConstraint(
            "(source = 'model' AND confidence IS NOT NULL AND quote IS NOT NULL AND quote_task_id IS NOT NULL)"
            " OR (source = 'manual' AND confidence IS NULL AND quote IS NULL AND quote_task_id IS NULL)",
            name="ck_knowledge_relations_provenance",
        ),
    )
    op.create_index(op.f("ix_knowledge_relations_to_id"), "knowledge_relations", ["to_id"], unique=False)
    # Relations the user deleted, restorable for the retention window.
    op.create_table(
        "knowledge_relation_trash",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("clerk_user_id", sa.String(length=256), nullable=False),
        sa.Column("from_id", sa.String(), nullable=False),
        sa.Column("to_id", sa.String(), nullable=False),
        sa.Column("kind", sa.String(), nullable=False),
        sa.Column("source", sa.String(), nullable=False),
        sa.Column("confidence", sa.Integer(), nullable=True),
        sa.Column("quote", sa.Text(), nullable=True),
        sa.Column("quote_task_id", sa.String(), nullable=True),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("deleted_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["from_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["to_id"], ["knowledge_points.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    for column in ("clerk_user_id", "from_id", "to_id", "deleted_at"):
        op.create_index(op.f(f"ix_knowledge_relation_trash_{column}"), "knowledge_relation_trash", [column], unique=False)
    # Every stored prerequisite edge was drawn by its user.
    op.execute(
        "INSERT INTO knowledge_relations (from_id, to_id, kind, state, source, created_at, updated_at) "
        "SELECT prerequisite_id, point_id, 'prerequisite', 'accepted', 'manual', created_at, created_at "
        "FROM knowledge_point_prerequisites"
    )
    op.drop_table("knowledge_point_prerequisites")


def downgrade() -> None:
    op.execute("LOCK TABLE knowledge_relations IN ACCESS EXCLUSIVE MODE")
    op.drop_table("knowledge_relation_trash")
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
    # The older schema holds accepted prerequisites only.
    op.execute(
        "INSERT INTO knowledge_point_prerequisites (point_id, prerequisite_id, created_at) "
        "SELECT to_id, from_id, created_at FROM knowledge_relations "
        "WHERE kind = 'prerequisite' AND state = 'accepted'"
    )
    op.drop_table("knowledge_relations")
