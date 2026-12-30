"""Add courses, course prerequisites and course_id on note_folders / task_jobs.

Revision ID: c9d0e1f2a3b4
Revises: b8c9d0e1f2a3
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "c9d0e1f2a3b4"
down_revision = "b8c9d0e1f2a3"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "courses",
        sa.Column("id", sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("name", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_courses_clerk_user_id"), "courses", ["clerk_user_id"], unique=False)
    op.create_index(op.f("ix_courses_created_at"), "courses", ["created_at"], unique=False)
    op.create_index(op.f("ix_courses_updated_at"), "courses", ["updated_at"], unique=False)
    op.create_index("ix_courses_clerk_user_sort", "courses", ["clerk_user_id", "sort_order"], unique=False)

    op.create_table(
        "course_prerequisites",
        sa.Column("course_id", sa.String(), nullable=False),
        sa.Column("prerequisite_id", sa.String(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("course_id <> prerequisite_id", name="ck_course_prerequisites_no_self_loop"),
        sa.ForeignKeyConstraint(["course_id"], ["courses.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["prerequisite_id"], ["courses.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("course_id", "prerequisite_id"),
    )
    op.create_index(
        op.f("ix_course_prerequisites_prerequisite_id"),
        "course_prerequisites",
        ["prerequisite_id"],
        unique=False,
    )

    for table in ("note_folders", "task_jobs"):
        op.add_column(table, sa.Column("course_id", sa.String(length=256), nullable=True))
        op.create_index(op.f(f"ix_{table}_course_id"), table, ["course_id"], unique=False)
        op.create_foreign_key(
            f"fk_{table}_course_id",
            table,
            "courses",
            ["course_id"],
            ["id"],
            ondelete="SET NULL",
        )


def downgrade():
    for table in ("task_jobs", "note_folders"):
        op.drop_constraint(f"fk_{table}_course_id", table, type_="foreignkey")
        op.drop_index(op.f(f"ix_{table}_course_id"), table_name=table)
        op.drop_column(table, "course_id")

    op.drop_index(op.f("ix_course_prerequisites_prerequisite_id"), table_name="course_prerequisites")
    op.drop_table("course_prerequisites")

    op.drop_index("ix_courses_clerk_user_sort", table_name="courses")
    op.drop_index(op.f("ix_courses_updated_at"), table_name="courses")
    op.drop_index(op.f("ix_courses_created_at"), table_name="courses")
    op.drop_index(op.f("ix_courses_clerk_user_id"), table_name="courses")
    op.drop_table("courses")
