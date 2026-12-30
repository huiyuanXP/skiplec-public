-- skiplec:statement
ALTER TABLE llm_provider_configs
    ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- skiplec:statement
ALTER TABLE llm_provider_configs
    ADD COLUMN IF NOT EXISTS sort_order INTEGER;
