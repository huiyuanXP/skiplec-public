-- skiplec:statement
CREATE TABLE IF NOT EXISTS plugin_settings (
    clerk_user_id TEXT NOT NULL,
    plugin_id VARCHAR(64) NOT NULL,
    enabled BOOLEAN NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, plugin_id)
);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS plugin_events (
    id BIGSERIAL PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    plugin_id VARCHAR(64) NOT NULL,
    event VARCHAR(32) NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error TEXT,
    failed_at TIMESTAMPTZ
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_plugin_events_plugin_user_id ON plugin_events (plugin_id, clerk_user_id, id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_plugin_events_next_attempt_at ON plugin_events (next_attempt_at) WHERE failed_at IS NULL;
