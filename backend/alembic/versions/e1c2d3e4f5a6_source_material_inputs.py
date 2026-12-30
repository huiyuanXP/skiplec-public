"""Normalize existing combined-upload task inputs to canonical fields.

Revision ID: e1c2d3e4f5a6
Revises: a4b5c6d7e8f9

The Data API twin is `persistence/sql/0039_source_material_inputs.sql`.
"""

import sqlalchemy as sa

from alembic import op

revision = "e1c2d3e4f5a6"
down_revision = "a4b5c6d7e8f9"
branch_labels = None
depends_on = None

_STATEMENTS = (
    """
    UPDATE task_jobs
    SET result = jsonb_set(
        result #- '{inputs,slides_keys}',
        '{inputs,keys}',
        result #> '{inputs,slides_keys}',
        true
    )
    WHERE jsonb_typeof(result -> 'inputs') = 'object'
      AND jsonb_typeof(result #> '{inputs,slides_keys}') = 'array'
      AND NOT ((result -> 'inputs') ? 'keys')
    """,
    """
    UPDATE task_jobs
    SET result = result #- '{inputs,slides_keys}'
    WHERE jsonb_typeof(result -> 'inputs') = 'object'
      AND (result -> 'inputs') ? 'slides_keys'
      AND (result -> 'inputs') ? 'keys'
    """,
    """
    UPDATE task_jobs
    SET result = jsonb_set(
        result #- '{inputs,recording_key}',
        '{inputs,file_key}',
        result #> '{inputs,recording_key}',
        true
    )
    WHERE jsonb_typeof(result -> 'inputs') = 'object'
      AND jsonb_typeof(result #> '{inputs,recording_key}') = 'string'
      AND NOT ((result -> 'inputs') ? 'file_key')
    """,
    """
    UPDATE task_jobs
    SET result = result #- '{inputs,recording_key}'
    WHERE jsonb_typeof(result -> 'inputs') = 'object'
      AND (result -> 'inputs') ? 'recording_key'
      AND (result -> 'inputs') ? 'file_key'
    """,
)


def upgrade() -> None:
    for statement in _STATEMENTS:
        op.execute(sa.text(statement))


def downgrade() -> None:
    # Canonical inputs stay readable by the previous revision; rewriting them back
    # would mislabel single-input tasks that already used those fields.
    pass
