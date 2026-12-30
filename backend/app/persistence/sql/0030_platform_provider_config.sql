-- skiplec:statement
-- The hosted edition's single administrator-managed built-in provider row.
-- One row (primary key 1); the per-user llm_provider_configs table keeps its schema.
CREATE TABLE IF NOT EXISTS platform_provider_config (
    id INTEGER PRIMARY KEY,
    driver VARCHAR(32) NOT NULL DEFAULT 'dmxapi',
    base_url VARCHAR(512) NOT NULL DEFAULT '',
    models_url VARCHAR(512) NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    default_model VARCHAR(256) NOT NULL DEFAULT '',
    model_ids JSONB,
    updated_at TIMESTAMP NOT NULL DEFAULT now()
);
