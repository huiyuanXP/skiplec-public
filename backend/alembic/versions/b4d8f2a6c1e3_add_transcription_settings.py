"""Add per-user transcription settings and snapshot the old environment configuration.

Revision ID: b4d8f2a6c1e3
Revises: a4f8c2e6b9d1

The Data API twin is `persistence/sql/0062_transcription_settings.sql`.
"""

import json
import os
from uuid import uuid4

import sqlalchemy as sa
import sqlmodel  # noqa: F401

from alembic import op

revision = "b4d8f2a6c1e3"
down_revision = "a4f8c2e6b9d1"
branch_labels = None
depends_on = None


def _create_table() -> None:
    op.create_table(
        "transcription_settings",
        sa.Column("clerk_user_id", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column("endpoint_id", sqlmodel.sql.sqltypes.AutoString(length=64), nullable=False),
        sa.Column("model", sqlmodel.sql.sqltypes.AutoString(length=256), nullable=False),
        sa.Column(
            "language", sqlmodel.sql.sqltypes.AutoString(length=16), nullable=False, server_default=""
        ),
        sa.Column("chunk_seconds", sa.Integer(), nullable=True),
        sa.Column("parallel", sa.Integer(), nullable=True),
        sa.Column("timestamps", sqlmodel.sql.sqltypes.AutoString(length=16), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["clerk_user_id"], ["auth_users.clerk_user_id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("clerk_user_id"),
    )


def _env_text(name: str, default: str = "") -> str:
    value = (os.environ.get(name) or "").strip()
    return value or default


def _normalize_url(url: str) -> str:
    value = (url or "").strip().rstrip("/")
    if value.endswith("/v1"):
        value = value[:-3].rstrip("/")
    return value


def _ensure_endpoint(conn, user: str, config: dict) -> str:
    wanted_url = _normalize_url(config["base_url"])
    wanted_key = config["api_key"]
    rows = conn.execute(
        sa.text("""
            SELECT provider_id, base_url, api_key FROM llm_provider_configs
            WHERE clerk_user_id = :user
              AND enabled
              AND deleted_at IS NULL
            ORDER BY created_at, id
        """),
        {"user": user},
    ).mappings()
    for row in rows:
        if _normalize_url(row["base_url"]) == wanted_url and (row["api_key"] or "").strip() == wanted_key:
            return row["provider_id"]

    base_id, base_name = "mistral-stt", "Mistral"
    existing_ids = set(
        conn.scalars(
            sa.text("SELECT provider_id FROM llm_provider_configs WHERE clerk_user_id = :user"),
            {"user": user},
        )
    )
    existing_names = set(
        conn.scalars(
            sa.text("SELECT display_name FROM llm_provider_configs WHERE clerk_user_id = :user"),
            {"user": user},
        )
    )
    endpoint_id, suffix = base_id, 2
    while endpoint_id in existing_ids:
        endpoint_id = f"{base_id}-{suffix}"
        suffix += 1
    display_name, name_suffix = base_name, 2
    while display_name in existing_names:
        display_name = f"{base_name} {name_suffix}"
        name_suffix += 1

    conn.execute(
        sa.text("""
            INSERT INTO llm_provider_configs
              (id, clerk_user_id, provider_id, display_name, driver, base_url, models_url, api_key,
               default_model, model_ids, is_active, enabled, sort_order, deleted_at, created_at, updated_at)
            VALUES (:id, :user, :endpoint_id, :display_name, 'openai_chat', :base_url, '', :api_key,
                    :model, CAST(:model_ids AS jsonb), false, true, NULL, NULL, now(), now())
        """),
        {
            "id": str(uuid4()),
            "user": user,
            "endpoint_id": endpoint_id,
            "display_name": display_name,
            "base_url": config["base_url"],
            "api_key": config["api_key"],
            "model": config["model"],
            "model_ids": json.dumps([config["model"]]),
        },
    )
    return endpoint_id


def _migrate_local(conn) -> None:
    if _env_text("STT_PROVIDER").lower() != "mistral":
        return
    api_key = _env_text("MISTRAL_API_KEY")
    if not api_key:
        return
    config = {
        "base_url": _env_text("MISTRAL_BASE_URL", "https://api.mistral.ai/v1"),
        "api_key": api_key,
        "model": _env_text("MISTRAL_STT_MODEL", "voxtral-mini-latest"),
    }
    previous = conn.engine.hide_parameters
    conn.engine.hide_parameters = True
    try:
        for user in conn.scalars(sa.text("SELECT clerk_user_id FROM auth_users")).all():
            endpoint_id = _ensure_endpoint(conn, user, config)
            conn.execute(
                sa.text("""
                    INSERT INTO transcription_settings
                      (clerk_user_id, endpoint_id, model, language, updated_at)
                    VALUES (:user, :endpoint_id, :model, '', now())
                """),
                {
                    "user": user,
                    "endpoint_id": endpoint_id,
                    "model": config["model"],
                },
            )
    finally:
        conn.engine.hide_parameters = previous


def upgrade() -> None:
    _create_table()
    if os.environ.get("APP_MODE", "").strip().lower() == "local":
        _migrate_local(op.get_bind())


def downgrade() -> None:
    op.drop_table("transcription_settings")
