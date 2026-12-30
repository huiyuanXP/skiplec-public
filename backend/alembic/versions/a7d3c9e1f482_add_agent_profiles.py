"""add agent profiles, provider settings and move purpose defaults to profiles

Revision ID: a7d3c9e1f482
Revises: b4e7c2d9f1a6

The Data API twin is `persistence/sql/0049_agent_profiles.sql`.
"""

import sqlalchemy as sa
import sqlmodel  # noqa: F401
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "a7d3c9e1f482"
down_revision = "b4e7c2d9f1a6"
branch_labels = None
depends_on = None

JSON_TYPE = sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql")

_PROFILE_ID = "'migrated-' || md5(provider_id || chr(10) || model)"

_MIGRATE_PURPOSE_DEFAULTS = f"""
INSERT INTO agent_profiles (
    clerk_user_id, profile_id, name, provider_id, endpoint_id, model,
    mode, thinking, system_prompt, updated_at
)
SELECT DISTINCT
    clerk_user_id,
    {_PROFILE_ID},
    left(model, 120),
    'pi',
    provider_id,
    model,
    '',
    '',
    '',
    CURRENT_TIMESTAMP
FROM purpose_defaults
WHERE COALESCE(provider_id, '') <> '' AND COALESCE(model, '') <> ''
ON CONFLICT (clerk_user_id, profile_id) DO NOTHING;
UPDATE purpose_defaults
SET profile_id = {_PROFILE_ID}
WHERE COALESCE(provider_id, '') <> '' AND COALESCE(model, '') <> '';
""".strip()

_RESTORE_PURPOSE_DEFAULTS = """
UPDATE purpose_defaults AS pd
SET provider_id = COALESCE(
        (SELECT ap.endpoint_id FROM agent_profiles AS ap
         WHERE ap.clerk_user_id = pd.clerk_user_id
           AND ap.profile_id = pd.profile_id
           AND ap.provider_id = 'pi'),
        ''),
    model = COALESCE(
        (SELECT ap.model FROM agent_profiles AS ap
         WHERE ap.clerk_user_id = pd.clerk_user_id
           AND ap.profile_id = pd.profile_id
           AND ap.provider_id = 'pi'),
        '')
""".strip()


def upgrade() -> None:
    op.create_table(
        "agent_profiles",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("profile_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("name", sqlmodel.sql.sqltypes.AutoString(length=120), nullable=False),
        sa.Column("provider_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column(
            "endpoint_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False, server_default=""
        ),
        sa.Column("model", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("mode", sqlmodel.sql.sqltypes.AutoString(length=128), nullable=False, server_default=""),
        sa.Column("thinking", sqlmodel.sql.sqltypes.AutoString(length=128), nullable=False, server_default=""),
        sa.Column("system_prompt", sa.Text(), nullable=False, server_default=""),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id", "profile_id"),
    )
    op.create_table(
        "agent_provider_settings",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("provider_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("hidden_models", JSON_TYPE, nullable=False, server_default=sa.text("'[]'")),
        sa.Column("additional_models", JSON_TYPE, nullable=False, server_default=sa.text("'[]'")),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id", "provider_id"),
    )
    op.add_column(
        "purpose_defaults",
        sa.Column("profile_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=True),
    )
    op.execute(_MIGRATE_PURPOSE_DEFAULTS)
    op.drop_column("purpose_defaults", "provider_id")
    op.drop_column("purpose_defaults", "model")
    op.create_foreign_key(
        "fk_purpose_defaults_profile",
        "purpose_defaults",
        "agent_profiles",
        ["clerk_user_id", "profile_id"],
        ["clerk_user_id", "profile_id"],
    )


def downgrade() -> None:
    op.drop_constraint("fk_purpose_defaults_profile", "purpose_defaults", type_="foreignkey")
    op.add_column(
        "purpose_defaults",
        sa.Column("provider_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=True),
    )
    op.add_column(
        "purpose_defaults",
        sa.Column("model", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=True),
    )
    op.execute(_RESTORE_PURPOSE_DEFAULTS)
    op.alter_column("purpose_defaults", "provider_id", nullable=False)
    op.alter_column("purpose_defaults", "model", nullable=False)
    op.drop_column("purpose_defaults", "profile_id")
    op.drop_table("agent_provider_settings")
    op.drop_table("agent_profiles")
