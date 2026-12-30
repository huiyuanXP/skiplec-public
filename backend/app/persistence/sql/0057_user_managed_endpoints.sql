-- skiplec:statement
ALTER TABLE llm_provider_configs ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_llm_provider_configs_deleted_at
    ON llm_provider_configs (deleted_at) WHERE deleted_at IS NOT NULL;

-- skiplec:statement
ALTER TABLE llm_provider_configs ALTER COLUMN driver SET DEFAULT 'openai_chat';

-- skiplec:statement
ALTER TABLE platform_provider_config ALTER COLUMN driver SET DEFAULT 'openai_chat';

-- skiplec:statement
UPDATE llm_provider_configs
SET driver = CASE driver WHEN 'responses' THEN 'openai_responses' ELSE 'openai_chat' END
WHERE driver IN ('dmxapi', 'openrouter', 'responses');

-- skiplec:statement
UPDATE platform_provider_config
SET driver = CASE driver WHEN 'responses' THEN 'openai_responses' ELSE 'openai_chat' END
WHERE driver IN ('dmxapi', 'openrouter', 'responses');
