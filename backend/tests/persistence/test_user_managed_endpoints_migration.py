"""Upgrade a real pre-383 database, including accounts whose settings came from the environment."""

import json
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import DataError, IntegrityError

from alembic import command
from tests.persistence.test_provider_enabled_order_migration import _alembic_config, fresh_database_url  # noqa: F401

BACKEND = Path(__file__).parents[2]
PREVIOUS = "d4a6b8c2e5f7"
REVISION = "d6a4f8b2c7e1"
SQL = BACKEND / "app/persistence/sql/0057_user_managed_endpoints.sql"
ENV = """
DMXAPI_API_KEY DMXAPI_BASE_URL DMXAPI_DEFAULT_MODEL NEWAPI_API_KEY NEWAPI_BASE_URL
UNCONFIGURED_API_KEY UNCONFIGURED_BASE_URL MINE_API_KEY MINE_BASE_URL OPENROUTER_API_KEY OPENROUTER_BASE_URL OPENROUTER_DEFAULT_MODEL
CODEX2API_TOKEN CODEX_PROXY_BASE_URL CODEX_PROXY_DEFAULT_MODEL MODEL_PROVIDER_MAP
USER_NOTE_GENERATION_MODELS USER_SLIDE_PARSING_MODELS USER_LECTURE_PARSING_MODELS USER_PARSING_MODELS
""".split()


@pytest.fixture
def config():
    return _alembic_config()


@pytest.fixture
def db(config, fresh_database_url, monkeypatch):  # noqa: F811
    for key in ENV:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("APP_MODE", "local")
    command.upgrade(config, PREVIOUS)
    scratch = create_engine(fresh_database_url)
    try:
        yield scratch
    finally:
        scratch.dispose()


def _user(conn, user="u"):
    conn.execute(
        text("""
        INSERT INTO auth_users (clerk_user_id, username, role, token_balance, created_at, updated_at)
        VALUES (:user, :user, 'user', 0, now(), now())
    """),
        {"user": user},
    )


def _endpoint(conn, endpoint, user="u", **fields):
    values = dict(
        driver="dmxapi",
        base_url="",
        models_url="",
        api_key="",
        default_model="",
        model_ids=None,
        is_active=False,
        enabled=True,
        sort_order=None,
        age=0,
        display_name=endpoint,
    )
    values.update(fields)
    if values["model_ids"] is not None:
        values["model_ids"] = json.dumps(values["model_ids"])
    conn.execute(
        text("""
        INSERT INTO llm_provider_configs
          (id, clerk_user_id, provider_id, display_name, driver, base_url, models_url, api_key,
           default_model, model_ids, is_active, enabled, sort_order, created_at, updated_at)
        VALUES (:id, :user, :endpoint, :display_name, :driver, :base_url, :models_url, :api_key,
                :default_model, CAST(:model_ids AS jsonb), :is_active, :enabled, :sort_order,
                now() - :age * interval '1 day', now())
    """),
        {**values, "id": f"{user}-{endpoint}", "user": user, "endpoint": endpoint},
    )


def _profile(conn, profile, endpoint, model="parse", provider="pi", user="u"):
    conn.execute(
        text("""
        INSERT INTO agent_profiles (clerk_user_id, profile_id, name, provider_id, endpoint_id, model, updated_at)
        VALUES (:user, :profile, :profile, :provider, :endpoint, :model, now())
    """),
        {"user": user, "profile": profile, "provider": provider, "endpoint": endpoint, "model": model},
    )


def _task(conn, task, kind="slides", status="pending", job_model="parse", user="u", result=None, **workflow):
    if result is None:
        result = {"workflow": workflow, "inputs": {"key": "keep"}}
    conn.execute(
        text("""
        INSERT INTO task_jobs (id, clerk_user_id, type, status, model, original_filename, progress, result,
                               created_at, updated_at)
        VALUES (:task, :user, :kind, :status, :model, 'source', 0, CAST(:result AS jsonb), now(), now())
    """),
        {
            "task": task,
            "user": user,
            "kind": kind,
            "status": status,
            "model": job_model,
            "result": json.dumps(result),
        },
    )


def _rows(db, user="u"):
    with db.connect() as conn:
        rows = conn.execute(
            text("""
            SELECT * FROM llm_provider_configs WHERE clerk_user_id = :user ORDER BY sort_order
        """),
            {"user": user},
        ).mappings()
        return {row.provider_id: row for row in rows}


def test_empty_settings_and_model_overrides(db, config, monkeypatch):
    monkeypatch.setenv("DMXAPI_DEFAULT_MODEL", "")
    monkeypatch.setenv("CODEX_PROXY_DEFAULT_MODEL", "")
    monkeypatch.setenv("CODEX2API_TOKEN", "fake")
    monkeypatch.setenv("USER_NOTE_GENERATION_MODELS", "")
    monkeypatch.setenv("USER_SLIDE_PARSING_MODELS", '[{"id":"m1"}, {"id":"m2"}, null]')
    monkeypatch.setenv("USER_LECTURE_PARSING_MODELS", "bad")
    monkeypatch.setenv("USER_PARSING_MODELS", '[{"id":"m2"},{"id":"m3"}]')
    monkeypatch.setenv("MODEL_PROVIDER_MAP", "{malformed")
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "dmxapi")
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert rows["dmxapi"].model_ids == ["m1", "m2", "m3"] and rows["dmxapi"].default_model == ""
    assert rows["codexProxy"].model_ids == []


def test_routes_move_only_system_selections_and_use_each_jobs_model(db, config, monkeypatch):
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-new")
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://new.example.test/v1")
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://router.example.test/v1")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fake-router")
    monkeypatch.setenv("UNCONFIGURED_BASE_URL", "https://unconfigured.example.test/v1")
    monkeypatch.setenv("DMXAPI_BASE_URL", "https://dmx.example.test/v1")
    monkeypatch.setenv("CODEX_PROXY_BASE_URL", "https://codex.example.test/v1")
    monkeypatch.setenv(
        "MODEL_PROVIDER_MAP",
        json.dumps(
            {
                "parse": "newapi",
                "write": "openrouter",
                "unconfigured": "unconfigured",
                "unknown": "mine",
                "bad": ["newapi"],
            }
        ),
    )
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "dmxapi", model_ids=["parse", "write", "unconfigured", "unknown"], default_model="parse")
        _endpoint(conn, "newapi", model_ids=["existing", "write"], default_model="write")
        _endpoint(conn, "codexProxy", driver="responses", model_ids=["parse"], default_model="parse")
        _endpoint(conn, "mine", model_ids=["parse"], default_model="parse")
        _profile(conn, "system", "dmxapi")
        _profile(conn, "custom", "mine")
        _profile(conn, "external", "dmxapi", provider="codex")
        _profile(conn, "missing-key", "dmxapi", model="unconfigured")
        _task(conn, "slides", provider="", note_model="write", slides_model="stale")
        _task(conn, "recording", "recording", "failed", provider="dmxapi", note_model="write", note_provider="mine")
        _task(conn, "audio", "recording", recording={"sources": ["transcript"]}, note_model="write")
        _task(conn, "note", "note_generation", "awaiting_outline_review", provider="dmxapi", note_model="write")
        _task(conn, "retry", "note_generation", "timed_out")
        _task(conn, "enrich", "note_enrichment", "processing", job_model="write")
        _task(conn, "sheet", "cheatsheet_generation", "processing", provider="dmxapi", model="write")
        _task(conn, "step", "note_step", input={"model": "write", "provider": "dmxapi"})
        _task(conn, "related", "relation_extraction", model="write")
        _task(conn, "inherited", provider="mine", note_model="write")
        _task(conn, "custom", provider="mine", note_model="write", note_provider="mine")
        _task(conn, "missing-key", job_model="unconfigured", provider="dmxapi")
        _task(conn, "finished", status="completed", provider="dmxapi")
        _task(conn, "cancelled", status="cancelled", provider="dmxapi")

    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert (rows["dmxapi"].model_ids, rows["dmxapi"].default_model) == (["unconfigured", "unknown"], "unconfigured")
    assert (rows["newapi"].model_ids, rows["newapi"].default_model) == (["existing", "parse"], "existing")
    assert rows["newapi"].api_key == "fake-new"
    assert rows["openrouter"].model_ids == ["write"]
    assert (rows["codexProxy"].model_ids, rows["codexProxy"].default_model) == ([], "")
    assert (rows["mine"].model_ids, rows["mine"].default_model) == (["parse"], "parse")
    with db.connect() as conn:
        profiles = dict(conn.execute(text("SELECT profile_id, endpoint_id FROM agent_profiles")).all())
        assert profiles == {"system": "newapi", "custom": "mine", "external": "dmxapi", "missing-key": "dmxapi"}
        results = dict(conn.execute(text("SELECT id, result FROM task_jobs")).all())
    assert all(r["inputs"] == {"key": "keep"} for r in results.values())
    jobs = {key: row["workflow"] for key, row in results.items()}
    assert jobs["slides"] == {
        "provider": "newapi",
        "note_model": "write",
        "note_provider": "openrouter",
        "slides_model": "stale",
    }
    assert jobs["recording"]["provider"] == "newapi" and jobs["recording"]["note_provider"] == "mine"
    assert "provider" not in jobs["audio"] and jobs["audio"]["note_provider"] == "openrouter"
    assert jobs["note"]["provider"] == jobs["note"]["note_provider"] == "openrouter"
    assert jobs["retry"]["provider"] == "newapi"
    assert jobs["sheet"]["provider"] == jobs["enrich"]["provider"] == "openrouter"
    assert jobs["step"]["input"]["provider"] == "openrouter"
    assert jobs["related"]["provider"] == "openrouter"
    assert jobs["inherited"] == {"provider": "mine", "note_model": "write"}
    assert jobs["custom"]["provider"] == jobs["custom"]["note_provider"] == "mine"
    for job in ("finished", "cancelled", "missing-key"):
        assert jobs[job] == {"provider": "dmxapi"}


def test_failure_rolls_back_schema_rows_and_references_before_retry(db, config, monkeypatch):
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://router.example.test/v1")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fake-router")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse": "openrouter"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "dmxapi", model_ids=["parse"])
        _profile(conn, "system", "dmxapi")
        _task(conn, "task", provider="dmxapi")
        conn.execute(
            text("""
            ALTER TABLE task_jobs ADD CONSTRAINT inject_failure
            CHECK (result->'workflow'->>'provider' <> 'openrouter')
        """)
        )
    before = _rows(db)
    with pytest.raises(IntegrityError, match="inject_failure"):
        command.upgrade(config, REVISION)
    assert _rows(db) == before
    assert "deleted_at" not in {c["name"] for c in inspect(db).get_columns("llm_provider_configs")}
    with db.begin() as conn:
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == PREVIOUS
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "dmxapi"
        conn.execute(text("ALTER TABLE task_jobs DROP CONSTRAINT inject_failure"))
    command.upgrade(config, REVISION)
    assert _rows(db)["openrouter"].model_ids == ["parse"]
    with db.connect() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "openrouter"
        assert conn.scalar(text("SELECT result->'workflow'->>'provider' FROM task_jobs")) == "openrouter"


def _schema_and_drivers(db):
    inspector = inspect(db)
    columns = {
        table: [(c["name"], str(c["type"]), c["nullable"]) for c in inspector.get_columns(table)]
        for table in ("llm_provider_configs", "platform_provider_config")
    }
    with db.connect() as conn:
        indexes = conn.scalars(
            text("""
            SELECT indexdef FROM pg_indexes
            WHERE tablename IN ('llm_provider_configs', 'platform_provider_config') ORDER BY indexname
        """)
        ).all()
        drivers = dict(conn.execute(text("SELECT provider_id, driver FROM llm_provider_configs")).all())
        platform = conn.scalar(text("SELECT driver FROM platform_provider_config"))
    return columns, indexes, drivers, platform


def test_hosted_upgrade_sql_parity_and_downgrade(db, config, monkeypatch):
    monkeypatch.setenv("APP_MODE", "clerk")
    monkeypatch.setenv("DMXAPI_API_KEY", "fake-dmx")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"dmxapi"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(conn, "openrouter", driver="openrouter")
        _endpoint(conn, "custom", driver="responses")
        _endpoint(conn, "newapi", driver="dmxapi")
        _profile(conn, "saved", "openrouter")
        _task(conn, "task", provider="openrouter")
        conn.execute(
            text("""
            INSERT INTO platform_provider_config (id, driver, base_url, models_url, api_key, default_model, updated_at)
            VALUES (1, 'dmxapi', '', '', '', '', now())
        """)
        )
    command.upgrade(config, REVISION)
    expected = _schema_and_drivers(db)
    columns, indexes, drivers, platform = expected
    assert ("deleted_at", "TIMESTAMP", True) in columns["llm_provider_configs"]
    assert any("ix_llm_provider_configs_deleted_at" in i and "WHERE (deleted_at IS NOT NULL)" in i for i in indexes)
    assert drivers == {"openrouter": "openai_chat", "custom": "openai_responses", "newapi": "openai_chat"}
    assert platform == "openai_chat"
    assert all(row.sort_order is None and row.model_ids is None and row.base_url == "" for row in _rows(db).values())
    with db.begin() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "openrouter"
        assert conn.scalar(text("SELECT result->'workflow'->>'provider' FROM task_jobs")) == "openrouter"
        _endpoint(conn, "trashed", driver="openai_chat")
        conn.execute(text("UPDATE llm_provider_configs SET deleted_at=now() WHERE provider_id='trashed'"))

    command.downgrade(config, PREVIOUS)
    columns, indexes, drivers, platform = _schema_and_drivers(db)
    assert "deleted_at" not in str(columns) and "deleted_at" not in str(indexes)
    assert drivers == {"openrouter": "openrouter", "custom": "responses", "newapi": "dmxapi"}
    assert platform == "dmxapi"
    for _ in range(2):
        with db.begin() as conn:
            for statement in SQL.read_text().split("-- skiplec:statement"):
                if statement.strip():
                    conn.execute(text(statement))
        assert _schema_and_drivers(db) == expected
        for table in ("llm_provider_configs", "platform_provider_config"):
            driver = next(c for c in inspect(db).get_columns(table) if c["name"] == "driver")
            assert "openai_chat" in driver["default"]


def test_environment_only_account_and_no_retained_default(db, config, monkeypatch):
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://router.example.test/v1")
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://new.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-new")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn)
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert list(rows) == ["newapi", "openrouter"]
    assert rows["newapi"].is_active and rows["newapi"].enabled
    assert not rows["openrouter"].is_active and rows["openrouter"].enabled
    assert rows["newapi"].model_ids == ["parse"] and rows["newapi"].api_key == "fake-new"


def test_failed_endpoint_write_hides_environment_key(db, config, monkeypatch, caplog):
    monkeypatch.setenv("DMXAPI_API_KEY", "fake-credential-never-log")
    monkeypatch.setenv("DMXAPI_BASE_URL", "https://api.example.test/" + "a" * 512)
    with db.begin() as conn:
        _user(conn)
    with pytest.raises(DataError) as exc:
        command.upgrade(config, REVISION)
    assert "fake-credential-never-log" not in str(exc.value)
    assert "fake-credential-never-log" not in caplog.text
    assert _rows(db) == {}


def test_route_uses_separate_endpoint_when_account_row_is_another_service(db, config, monkeypatch):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://env-a.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-env-a")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn, "u")
        _user(conn, "other")
        _endpoint(
            conn,
            "newapi",
            user="u",
            base_url="https://account-b.example.test/v1",
            api_key="fake-b",
            model_ids=["parse"],
            default_model="parse",
        )
        _profile(conn, "note", "dmxapi", user="u")
        conn.execute(
            text("""
            INSERT INTO purpose_defaults (clerk_user_id, purpose, profile_id, updated_at)
            VALUES ('u', 'note_generation', 'note', now())
        """)
        )
        _task(conn, "u-task", user="u", provider="dmxapi")
        _profile(conn, "note", "dmxapi", user="other")
        _task(conn, "other-task", user="other", provider="dmxapi")

    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert (rows["newapi"].base_url, rows["newapi"].api_key) == (
        "https://account-b.example.test/v1",
        "fake-b",
    )
    assert rows["newapi"].model_ids == []
    routed = rows["newapi-routed"]
    assert (routed.base_url, routed.api_key, routed.model_ids) == (
        "https://env-a.example.test/v1",
        "fake-env-a",
        ["parse"],
    )
    assert routed.display_name == "NewAPI (deploy)"
    other = _rows(db, "other")
    assert "newapi-routed" not in other
    assert (other["newapi"].base_url, other["newapi"].api_key, other["newapi"].model_ids) == (
        "https://env-a.example.test/v1",
        "fake-env-a",
        ["parse"],
    )
    with db.connect() as conn:
        assert dict(conn.execute(text("SELECT clerk_user_id, endpoint_id FROM agent_profiles")).all()) == {
            "u": "newapi-routed",
            "other": "newapi",
        }
        assert conn.scalar(text("SELECT profile_id FROM purpose_defaults WHERE clerk_user_id = 'u'")) == "note"
        results = dict(conn.execute(text("SELECT id, result FROM task_jobs")).all())
    assert results["u-task"]["workflow"]["provider"] == "newapi-routed"
    assert results["other-task"]["workflow"]["provider"] == "newapi"


def test_route_gets_own_endpoint_when_account_row_is_disabled(db, config, monkeypatch):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://env-a.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-env-a")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "newapi",
            base_url="https://env-a.example.test/v1",
            api_key="fake-own",
            model_ids=["parse"],
            default_model="parse",
            enabled=False,
        )
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert not rows["newapi"].enabled
    assert (rows["newapi"].base_url, rows["newapi"].api_key) == ("https://env-a.example.test/v1", "fake-own")
    routed = rows["newapi-routed"]
    assert routed.enabled and routed.base_url == "https://env-a.example.test/v1"
    assert (routed.api_key, routed.model_ids) == ("fake-env-a", ["parse"])


@pytest.mark.parametrize("base_url", ["", "https://env-a.example.test/v1/"])
def test_route_separates_row_at_same_address_with_account_key(db, config, monkeypatch, base_url):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://env-a.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-env-a")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "newapi",
            base_url=base_url,
            api_key="fake-own",
            model_ids=["parse"],
            default_model="parse",
        )
        _profile(conn, "note", "dmxapi")
        conn.execute(
            text("""
            INSERT INTO purpose_defaults (clerk_user_id, purpose, profile_id, updated_at)
            VALUES ('u', 'note_generation', 'note', now())
        """)
        )
        _task(conn, "task", provider="dmxapi")
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert rows["newapi"].api_key == "fake-own"
    routed = rows["newapi-routed"]
    assert (routed.api_key, routed.model_ids) == ("fake-env-a", ["parse"])
    with db.connect() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles WHERE profile_id = 'note'")) == "newapi-routed"
        assert (
            conn.scalar(
                text("""
                SELECT p.endpoint_id FROM purpose_defaults d
                JOIN agent_profiles p USING (clerk_user_id, profile_id)
                WHERE d.clerk_user_id = 'u' AND d.purpose = 'note_generation'
            """)
            )
            == "newapi-routed"
        )
        assert (
            conn.scalar(text("SELECT result->'workflow'->>'provider' FROM task_jobs WHERE id = 'task'"))
            == "newapi-routed"
        )


@pytest.mark.parametrize("api_key", ["", "fake-env-a"])
def test_route_keeps_row_without_account_key(db, config, monkeypatch, api_key):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://env-a.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-env-a")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "newapi",
            base_url="https://env-a.example.test/v1",
            api_key=api_key,
            model_ids=["parse"],
            default_model="parse",
        )
        _profile(conn, "saved", "dmxapi")
        _task(conn, "task", provider="dmxapi")
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert "newapi-routed" not in rows
    assert rows["newapi"].api_key == "fake-env-a"
    assert rows["newapi"].model_ids == ["parse"]
    with db.connect() as conn:
        assert conn.scalar(text("SELECT endpoint_id FROM agent_profiles")) == "newapi"
        assert conn.scalar(text("SELECT result->'workflow'->>'provider' FROM task_jobs")) == "newapi"


def test_disabled_row_keeps_its_references_and_models(db, config, monkeypatch):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://env-a.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-env-a")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi"}')
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "newapi",
            base_url="https://env-a.example.test/v1",
            api_key="fake-own",
            model_ids=["parse"],
            default_model="parse",
            enabled=False,
        )
        _profile(conn, "own", "newapi")
        _profile(conn, "deploy", "dmxapi")
        _task(
            conn,
            "own-review",
            kind="note_generation",
            status="awaiting_outline_review",
            result={
                "note_selection": {"model": "parse", "provider": "newapi"},
                "outline_review": {"language": "English", "provider": "newapi"},
                "inputs": {"key": "keep"},
            },
        )
        _task(
            conn,
            "deploy-review",
            kind="note_generation",
            status="awaiting_outline_review",
            result={
                "note_selection": {"model": "parse", "provider": "dmxapi"},
                "outline_review": {"language": "English", "provider": "dmxapi"},
                "inputs": {"key": "keep"},
            },
        )
        _task(
            conn,
            "own-slides",
            status="failed",
            result={"workflow": {"provider": "newapi"}, "inputs": {"key": "keep"}},
        )
        _task(
            conn,
            "deploy-slides",
            status="failed",
            result={"workflow": {"provider": "dmxapi"}, "inputs": {"key": "keep"}},
        )
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert not rows["newapi"].enabled
    assert rows["newapi"].model_ids == ["parse"]
    assert rows["newapi"].default_model == "parse"
    with db.connect() as conn:
        profiles = dict(conn.execute(text("SELECT profile_id, endpoint_id FROM agent_profiles")).all())
        results = dict(conn.execute(text("SELECT id, result FROM task_jobs")).all())
    assert profiles == {"own": "newapi", "deploy": "newapi-routed"}
    assert results["own-review"]["note_selection"] == {"model": "parse", "provider": "newapi"}
    assert results["own-review"]["outline_review"] == {"language": "English", "provider": "newapi"}
    assert results["own-slides"]["workflow"] == {"provider": "newapi"}
    assert results["deploy-review"]["note_selection"] == {"model": "parse", "provider": "newapi-routed"}
    assert results["deploy-review"]["outline_review"] == {
        "language": "English",
        "provider": "newapi-routed",
    }
    assert results["deploy-slides"]["workflow"] == {"provider": "newapi-routed"}


def test_routes_waiting_outline_and_retry_selections_without_workflow(db, config, monkeypatch):
    monkeypatch.setenv("NEWAPI_BASE_URL", "https://new.example.test/v1")
    monkeypatch.setenv("NEWAPI_API_KEY", "fake-new")
    monkeypatch.setenv("OPENROUTER_BASE_URL", "https://router.example.test/v1")
    monkeypatch.setenv("OPENROUTER_API_KEY", "fake-router")
    monkeypatch.setenv("MODEL_PROVIDER_MAP", '{"parse":"newapi","write":"openrouter"}')
    with db.begin() as conn:
        _user(conn)
        _task(
            conn,
            "both",
            kind="note_generation",
            status="awaiting_outline_review",
            result={
                "note_selection": {"model": "parse", "provider": "dmxapi"},
                "outline_review": {"language": "English", "provider": "dmxapi"},
                "inputs": {"key": "keep"},
            },
        )
        _task(
            conn,
            "retry",
            kind="note_generation",
            status="failed",
            result={"note_selection": {"model": "write", "provider": "dmxapi"}, "inputs": {"key": "keep"}},
        )
        _task(
            conn,
            "external",
            kind="note_generation",
            status="awaiting_outline_review",
            job_model="parse",
            result={
                "outline_review": {
                    "language": "English",
                    "provider": "claude",
                    "chapter_model": "write",
                    "chapter_provider": "dmxapi",
                },
                "inputs": {"key": "keep"},
            },
        )
        _task(
            conn,
            "done",
            kind="note_generation",
            status="completed",
            job_model="parse",
            result={
                "outline_review": {
                    "language": "English",
                    "provider": "claude",
                    "chapter_model": "write",
                    "chapter_provider": "dmxapi",
                },
                "note_selection": {"model": "write", "provider": "dmxapi"},
                "inputs": {"key": "keep"},
            },
        )
    command.upgrade(config, REVISION)
    with db.connect() as conn:
        results = dict(conn.execute(text("SELECT id, result FROM task_jobs")).all())
    assert results["both"]["note_selection"] == {"model": "parse", "provider": "newapi"}
    assert results["both"]["outline_review"] == {"language": "English", "provider": "newapi"}
    assert results["both"]["inputs"] == {"key": "keep"}
    assert set(results["both"]) == {"note_selection", "outline_review", "inputs"}
    assert results["retry"]["note_selection"] == {"model": "write", "provider": "openrouter"}
    assert set(results["retry"]) == {"note_selection", "inputs"}
    assert results["external"]["outline_review"] == {
        "language": "English",
        "provider": "claude",
        "chapter_model": "write",
        "chapter_provider": "openrouter",
    }
    assert results["external"]["inputs"] == {"key": "keep"}
    assert set(results["external"]) == {"outline_review", "inputs"}
    assert results["done"] == {
        "outline_review": {
            "language": "English",
            "provider": "claude",
            "chapter_model": "write",
            "chapter_provider": "dmxapi",
        },
        "note_selection": {"model": "write", "provider": "dmxapi"},
        "inputs": {"key": "keep"},
    }


def test_disabled_openrouter_hands_default_to_enabled_custom_endpoint(db, config, monkeypatch):
    with db.begin() as conn:
        _user(conn)
        _endpoint(
            conn,
            "openrouter",
            driver="openrouter",
            base_url="https://openrouter.ai/api/v1",
            api_key="fake-router",
            model_ids=["openrouter/auto"],
            default_model="openrouter/auto",
            enabled=False,
        )
        _endpoint(
            conn,
            "custom",
            base_url="https://custom.example.test/v1",
            api_key="fake-custom",
            model_ids=["custom-model"],
            default_model="custom-model",
        )
    command.upgrade(config, REVISION)
    rows = _rows(db)
    assert list(rows) == ["openrouter", "custom"]
    assert rows["custom"].is_active and rows["custom"].enabled
    assert not rows["openrouter"].is_active and not rows["openrouter"].enabled
