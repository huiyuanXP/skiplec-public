"""Snapshot local accounts' resolved endpoints and persist model routes.

Data API installations use 0057_user_managed_endpoints.sql for the hosted changes.
"""

import json
import os
import re
from dataclasses import dataclass, replace
from uuid import uuid4

import sqlalchemy as sa

from alembic import op

revision = "d6a4f8b2c7e1"
down_revision = "d4a6b8c2e5f7"
branch_labels = None
depends_on = None

_MODEL_LISTS = (
    "USER_NOTE_GENERATION_MODELS",
    "USER_SLIDE_PARSING_MODELS",
    "USER_LECTURE_PARSING_MODELS",
    "USER_PARSING_MODELS",
)


def _json_setting(name):
    try:
        return json.loads(os.environ.get(name, ""))
    except json.JSONDecodeError:
        return None


def _dmxapi_models(default):
    models = [default]
    # Even an empty override selected the operator's lists in Settings.
    if any(name in os.environ for name in _MODEL_LISTS):
        for name in _MODEL_LISTS:
            items = _json_setting(name)
            if isinstance(items, list):
                models.extend(item.get("id") for item in items if isinstance(item, dict))
    else:
        models.extend(["gpt-6-luna", "gpt-6.1-sol", "claude-opus-5-5"])
    return list(dict.fromkeys(m for m in models if isinstance(m, str) and m))


@dataclass(frozen=True)
class _Default:
    name: str
    base_url: str
    api_key: str
    default_model: str
    models: list[str]
    driver: str = "openai_chat"


def _defaults():
    env = os.environ
    dmx_model = env.get("DMXAPI_DEFAULT_MODEL", "gpt-4o-mini")
    codex_model = env.get("CODEX_PROXY_DEFAULT_MODEL", "gpt-5.5")
    mapping = _json_setting("MODEL_PROVIDER_MAP")
    if not isinstance(mapping, dict):
        mapping = {}

    def routed(endpoint, name):
        url = env.get(f"{endpoint.upper()}_BASE_URL", "").strip()
        models = [m for m, target in mapping.items() if target == endpoint and url]
        return _Default(name, url, env.get(f"{endpoint.upper()}_API_KEY", ""), "", models)

    # Dict order is the display order before applying each user's explicit positions.
    defaults = {
        "dmxapi": _Default(
            "DMXAPI",
            env.get("DMXAPI_BASE_URL", "").strip(),
            env.get("DMXAPI_API_KEY", ""),
            dmx_model,
            _dmxapi_models(dmx_model),
        ),
        "newapi": routed("newapi", "NewAPI"),
        "openrouter": _Default(
            "OpenRouter",
            env.get("OPENROUTER_BASE_URL", "").strip(),
            env.get("OPENROUTER_API_KEY", ""),
            env.get("OPENROUTER_DEFAULT_MODEL", "openrouter/auto"),
            [],
        ),
        "codexProxy": _Default(
            "Local codexProxy",
            env.get("CODEX_PROXY_BASE_URL", "").strip(),
            env.get("CODEX2API_TOKEN", ""),
            codex_model,
            [codex_model] if codex_model else [],
            "openai_responses",
        ),
    }
    for target in mapping.values():
        if not isinstance(target, str) or target in defaults or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", target):
            continue
        service = routed(target, target)
        if service.base_url or service.api_key.strip():
            defaults[target] = service
    configured = {key for key, d in defaults.items() if d.base_url.strip() and d.api_key.strip()}
    routes = {m: t for m, t in mapping.items() if m and isinstance(t, str) and t in configured}
    return defaults, routes


def _resolve(endpoint, row, default, routes):
    saved_url = row.get("base_url", "")
    url = saved_url if saved_url.strip() else default.base_url
    enabled = row.get("enabled", True) and bool(url)
    # An operator credential belongs only to the operator's exact API base.
    key = row.get("api_key") or (default.api_key if url.rstrip("/") == default.base_url.rstrip("/") else "")
    models = row.get("model_ids")
    if models is None:
        models = default.models
    model = row.get("default_model") or default.default_model
    # A disabled row keeps its saved models so re-enabling restores the original references.
    if enabled:
        models = [m for m in models if routes.get(m, endpoint) == endpoint]
        models.extend(m for m, target in routes.items() if target == endpoint and m not in models)
        if routes.get(model, endpoint) != endpoint:
            model = models[0] if models else ""
    return dict(
        display_name=row.get("display_name", default.name),
        driver=row.get("driver", default.driver),
        base_url=url,
        models_url=row.get("models_url", ""),
        api_key=key,
        default_model=model,
        model_ids=models,
        enabled=enabled,
    )


def _account_routes(stored, defaults, routes):
    # Address, driver and key are all part of a service. An account row that shares the
    # target ID but differs in any of them, or is disabled, stays as saved for a separate route.
    defaults, routes = dict(defaults), dict(routes)
    for target in sorted(set(routes.values())):
        row, default = stored.get(target), defaults[target]
        if not row or (
            row.enabled
            and (row.base_url or default.base_url).rstrip("/") == default.base_url.rstrip("/")
            and row.driver == default.driver
            and (not row.get("api_key") or row.get("api_key") == default.api_key)
        ):
            continue
        suffix = "-routed"
        index = 2
        while (new_id := target[: 64 - len(suffix)] + suffix) in stored or new_id in defaults:
            suffix = f"-routed-{index}"
            index += 1
        models = [m for m, t in routes.items() if t == target]
        defaults[new_id] = replace(
            default, name=f"{default.name} (deploy)", default_model="", models=models
        )
        for m in list(routes):
            if routes[m] == target:
                routes[m] = new_id
    return defaults, routes


def _stored_rows(conn, table, user):
    select = sa.select(table).where(table.c.clerk_user_id == user).order_by(table.c.created_at, table.c.id)
    return {row.provider_id: row for row in conn.execute(select).mappings()}


def _snapshot_user(conn, table, user, stored, defaults, routes):
    active = next((key for key, row in stored.items() if row.is_active), "dmxapi")
    referenced = set(
        conn.scalars(sa.text("SELECT endpoint_id FROM agent_profiles WHERE clerk_user_id = :u"), {"u": user})
    )
    order = [
        key
        for key, d in defaults.items()
        if key == "openrouter" or key in stored or key in referenced or d.api_key.strip() or d.base_url
    ]
    order.extend(key for key in stored if key not in defaults)

    def position(key):
        index = stored.get(key, {}).get("sort_order")
        return index is None, index or 0

    resolved = {}
    for key in order:
        row = stored.get(key, {})
        if key in defaults:
            resolved[key] = _resolve(key, row, defaults[key], routes)
        else:
            resolved[key] = {
                "enabled": row.enabled and bool(row.base_url.strip()),
                "api_key": row.api_key or "",
                "model_ids": row.model_ids or [],
            }

    ordered = sorted(order, key=position)
    if active not in resolved or not resolved[active]["enabled"]:
        enabled = [key for key in ordered if resolved[key]["enabled"]]
        active = next(
            (key for key in enabled if resolved[key]["api_key"].strip() and resolved[key]["model_ids"]),
            enabled[0] if enabled else "openrouter",
        )

    for index, key in enumerate(ordered):
        row = stored.get(key, {})
        values = {"sort_order": index, "is_active": key == active}
        if key in defaults:
            values.update(resolved[key])
        else:
            values["enabled"] = resolved[key]["enabled"]
        if row:
            conn.execute(table.update().where(table.c.id == row.id).values(**values))
        else:
            conn.execute(
                table.insert().values(
                    id=str(uuid4()),
                    clerk_user_id=user,
                    provider_id=key,
                    created_at=sa.func.now(),
                    updated_at=sa.func.now(),
                    **values,
                )
            )


def _task_selection(task, workflow):
    if task.type == "note_generation":
        return workflow, workflow.get("note_model") or task.model
    if task.type in ("note_enrichment", "cheatsheet_generation", "relation_extraction"):
        return workflow, workflow.get("model") or task.model
    if task.type == "note_step":
        params = workflow.get("input")
        if isinstance(params, dict):
            return params, params.get("model")
    if task.type == "recording":
        recording = workflow.get("recording")
        sources = (
            recording.get("sources")
            if isinstance(recording, dict)
            else workflow.get("selected_sources") or task.sources
        )
        if sources and "screenshot" not in sources:
            return workflow, None
    return workflow, task.model


def _routed(current, chosen, routes, system):
    target = routes.get(chosen) if isinstance(chosen, str) else None
    if target and current != target and (not current or current in system):
        return target
    return None


def _route_references(conn, user, system, routes):
    conn.execute(
        sa.text("""
        UPDATE agent_profiles SET endpoint_id = :target
        WHERE clerk_user_id = :user AND provider_id = 'pi'
          AND endpoint_id = ANY(:system) AND model = :model
    """),
        [{"model": m, "target": t, "user": user, "system": list(system)} for m, t in routes.items()],
    )

    tasks = conn.execute(
        sa.text("""
        SELECT id, type, model, result, result#>'{inputs,selected_sources}' AS sources
        FROM task_jobs
        WHERE clerk_user_id = :user
          AND type IN ('slides', 'recording', 'note_generation', 'note_step', 'note_enrichment',
                       'cheatsheet_generation', 'relation_extraction')
          AND status NOT IN ('completed', 'cancelled')
          AND jsonb_typeof(result) = 'object'
          AND (
              jsonb_typeof(result->'workflow') = 'object'
              OR jsonb_typeof(result->'note_selection') = 'object'
              OR jsonb_typeof(result->'outline_review') = 'object'
          )
        FOR UPDATE
    """),
        {"user": user},
    )
    for task in tasks:
        result = task.result
        patch = {}
        workflow = result.get("workflow")
        if isinstance(workflow, dict):
            selection, model = _task_selection(task, workflow)
            # Upload validation inherited the explicit parsing endpoint for an omitted note endpoint.
            note_provider = workflow.get("note_provider") or workflow.get("provider")
            changed = False
            for record, field, chosen, current in (
                (selection, "provider", model, selection.get("provider")),
                (workflow, "note_provider", workflow.get("note_model"), note_provider),
            ):
                target = _routed(current, chosen, routes, system)
                if target is not None:
                    record[field] = target
                    changed = True
            if changed:
                patch["workflow"] = workflow
        note_selection = result.get("note_selection")
        if isinstance(note_selection, dict):
            target = _routed(note_selection.get("provider"), note_selection.get("model"), routes, system)
            if target is not None:
                note_selection["provider"] = target
                patch["note_selection"] = note_selection
        review = result.get("outline_review")
        if isinstance(review, dict):
            changed = False
            for field, chosen in (
                ("provider", task.model),
                ("chapter_provider", review.get("chapter_model")),
            ):
                target = _routed(review.get(field), chosen, routes, system)
                if target is not None:
                    review[field] = target
                    changed = True
            if changed:
                patch["outline_review"] = review
        if patch:
            conn.execute(
                sa.text("UPDATE task_jobs SET result = result || CAST(:patch AS jsonb) WHERE id = :id"),
                {"patch": json.dumps(patch), "id": task.id},
            )


def upgrade() -> None:
    op.add_column("llm_provider_configs", sa.Column("deleted_at", sa.DateTime(), nullable=True))
    op.create_index(
        "ix_llm_provider_configs_deleted_at",
        "llm_provider_configs",
        ["deleted_at"],
        postgresql_where=sa.text("deleted_at IS NOT NULL"),
    )
    for table in ("llm_provider_configs", "platform_provider_config"):
        op.execute(f"""
            UPDATE {table}
            SET driver = CASE driver WHEN 'responses' THEN 'openai_responses' ELSE 'openai_chat' END
            WHERE driver IN ('dmxapi', 'openrouter', 'responses')
        """)

    if os.environ.get("APP_MODE", "").strip().lower() == "local":
        conn = op.get_bind()
        # Hide credentials in SQLAlchemy diagnostics even when a write fails.
        previous = conn.engine.hide_parameters
        conn.engine.hide_parameters = True
        try:
            defaults, routes = _defaults()
            system = tuple(defaults)
            endpoints = sa.Table("llm_provider_configs", sa.MetaData(), autoload_with=conn)
            for user in conn.scalars(sa.text("SELECT clerk_user_id FROM auth_users")):
                stored = _stored_rows(conn, endpoints, user)
                account_system = [key for key in system if key not in stored or stored[key].enabled]
                account_defaults, account_routes = _account_routes(stored, defaults, routes)
                # Retention reads the original profile references, before routing changes them.
                _snapshot_user(conn, endpoints, user, stored, account_defaults, account_routes)
                if account_routes:
                    _route_references(conn, user, account_system, account_routes)
        finally:
            conn.engine.hide_parameters = previous


def downgrade() -> None:
    op.execute("DELETE FROM llm_provider_configs WHERE deleted_at IS NOT NULL")
    op.drop_index("ix_llm_provider_configs_deleted_at", table_name="llm_provider_configs")
    op.drop_column("llm_provider_configs", "deleted_at")
    for table in ("llm_provider_configs", "platform_provider_config"):
        op.execute(f"""
            UPDATE {table}
            SET driver = CASE driver WHEN 'openai_responses' THEN 'responses' ELSE 'dmxapi' END
            WHERE driver IN ('openai_chat', 'openai_responses')
        """)
    op.execute("UPDATE llm_provider_configs SET driver = 'openrouter' WHERE provider_id = 'openrouter'")
