-- skiplec:statement
CREATE TABLE IF NOT EXISTS llm_provider_configs (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    driver TEXT NOT NULL DEFAULT 'dmxapi',
    base_url TEXT NOT NULL DEFAULT '',
    models_url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    default_model TEXT NOT NULL DEFAULT '',
    model_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE UNIQUE INDEX IF NOT EXISTS ix_llm_provider_configs_user_provider
    ON llm_provider_configs (clerk_user_id, provider_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_llm_provider_configs_user_active
    ON llm_provider_configs (clerk_user_id, is_active);
