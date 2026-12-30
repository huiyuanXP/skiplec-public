-- skiplec:statement
CREATE TABLE IF NOT EXISTS purpose_defaults (
    clerk_user_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, purpose)
);
