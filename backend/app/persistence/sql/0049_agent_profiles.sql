-- skiplec:statement
-- One named Agent Provider bundle per user; `endpoint_id` is the pi model API connection.
CREATE TABLE IF NOT EXISTS agent_profiles (
    clerk_user_id VARCHAR(256) NOT NULL,
    profile_id VARCHAR(64) NOT NULL,
    name VARCHAR(120) NOT NULL,
    provider_id VARCHAR(64) NOT NULL,
    endpoint_id VARCHAR(64) NOT NULL DEFAULT '',
    model VARCHAR(256) NOT NULL,
    mode VARCHAR(128) NOT NULL DEFAULT '',
    thinking VARCHAR(128) NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, profile_id)
);

-- skiplec:statement
-- One user's switches for an external Agent Provider.
CREATE TABLE IF NOT EXISTS agent_provider_settings (
    clerk_user_id VARCHAR(256) NOT NULL,
    provider_id VARCHAR(64) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    hidden_models JSONB NOT NULL DEFAULT '[]'::jsonb,
    additional_models JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, provider_id)
);

-- skiplec:statement
ALTER TABLE purpose_defaults ADD COLUMN IF NOT EXISTS profile_id VARCHAR(64);

-- skiplec:statement
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'purpose_defaults'
          AND column_name = 'provider_id'
    ) AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'purpose_defaults'
          AND column_name = 'model'
    ) THEN
        INSERT INTO agent_profiles (
            clerk_user_id, profile_id, name, provider_id, endpoint_id, model,
            mode, thinking, system_prompt, updated_at
        )
        SELECT DISTINCT
            clerk_user_id,
            'migrated-' || md5(provider_id || chr(10) || model),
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
        SET profile_id = 'migrated-' || md5(provider_id || chr(10) || model)
        WHERE COALESCE(provider_id, '') <> '' AND COALESCE(model, '') <> '';
    END IF;
END $$;

-- skiplec:statement
ALTER TABLE purpose_defaults DROP COLUMN IF EXISTS provider_id;

-- skiplec:statement
ALTER TABLE purpose_defaults DROP COLUMN IF EXISTS model;

-- skiplec:statement
ALTER TABLE purpose_defaults DROP CONSTRAINT IF EXISTS fk_purpose_defaults_profile;

-- skiplec:statement
ALTER TABLE purpose_defaults
    ADD CONSTRAINT fk_purpose_defaults_profile
    FOREIGN KEY (clerk_user_id, profile_id) REFERENCES agent_profiles (clerk_user_id, profile_id);
