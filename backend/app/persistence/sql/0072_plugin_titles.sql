-- skiplec:statement
CREATE TABLE IF NOT EXISTS plugin_titles (
    plugin_id VARCHAR(64) PRIMARY KEY,
    titles JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
