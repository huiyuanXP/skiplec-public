-- skiplec:statement
-- Outcome of one paid translation call; keyed by SHA-256 of the caller's attempt identity.
CREATE TABLE IF NOT EXISTS translation_attempts (
    attempt_key VARCHAR(64) PRIMARY KEY,
    attempt_id VARCHAR(36) NOT NULL,
    failure TEXT,
    outcome TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_translation_attempts_started_at
    ON translation_attempts (started_at);
