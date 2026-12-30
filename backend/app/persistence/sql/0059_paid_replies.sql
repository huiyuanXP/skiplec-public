-- skiplec:statement
-- One accepted reply fragment kept across retries of the same paid attempt.
CREATE TABLE IF NOT EXISTS paid_replies (
    attempt_key VARCHAR(64) NOT NULL,
    fingerprint VARCHAR(64) NOT NULL,
    reply TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (attempt_key, fingerprint)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_paid_replies_created_at
    ON paid_replies (created_at);
