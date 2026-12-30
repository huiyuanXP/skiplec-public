-- skiplec:statement
-- One speech-to-text configuration per user: endpoint, model, language and chunking options.
CREATE TABLE IF NOT EXISTS transcription_settings (
    clerk_user_id VARCHAR(256) PRIMARY KEY,
    endpoint_id VARCHAR(64) NOT NULL,
    model VARCHAR(256) NOT NULL,
    language VARCHAR(16) NOT NULL DEFAULT '',
    chunk_seconds INTEGER,
    parallel INTEGER,
    timestamps VARCHAR(16),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
