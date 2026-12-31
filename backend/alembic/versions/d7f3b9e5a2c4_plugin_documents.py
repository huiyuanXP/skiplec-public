"""Index plugin documents and their links to notes, knowledge points and courses.

Revision ID: d7f3b9e5a2c4
Revises: c8e2f4a6b1d3

The Data API twin is `persistence/sql/0068_plugin_documents.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "d7f3b9e5a2c4"
down_revision = "c8e2f4a6b1d3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "plugin_documents",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("clerk_user_id", sa.Text(), nullable=False),
        sa.Column("kind", sa.String(128), nullable=False),
        sa.Column("key", sa.String(128), nullable=False),
        sa.Column("name", sa.String(256), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("clerk_user_id", "kind", "key", name="uq_plugin_documents_user_kind_key"),
    )
    op.create_index("ix_plugin_documents_deleted_at", "plugin_documents", ["deleted_at"])
    op.create_table(
        "plugin_document_links",
        sa.Column("document_id", sa.Text(), nullable=False),
        sa.Column("target_type", sa.String(16), nullable=False),
        sa.Column("target_id", sa.String(256), nullable=False),
        sa.Column("merged_from", sa.String(256), nullable=True),
        sa.CheckConstraint(
            "target_type IN ('note', 'point', 'course')", name="plugin_document_links_target_type_check"
        ),
        sa.ForeignKeyConstraint(["document_id"], ["plugin_documents.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("document_id", "target_type", "target_id"),
    )
    op.create_index("ix_plugin_document_links_target", "plugin_document_links", ["target_type", "target_id"])


def downgrade() -> None:
    op.drop_index("ix_plugin_document_links_target", table_name="plugin_document_links")
    op.drop_table("plugin_document_links")
    op.drop_index("ix_plugin_documents_deleted_at", table_name="plugin_documents")
    op.drop_table("plugin_documents")
