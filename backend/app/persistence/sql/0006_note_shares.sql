-- skiplec:statement
CREATE TABLE IF NOT EXISTS note_shares (
    source_task_id TEXT PRIMARY KEY,
    owner_clerk_user_id TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_note_shares_owner_active
    ON note_shares (owner_clerk_user_id, is_active);
