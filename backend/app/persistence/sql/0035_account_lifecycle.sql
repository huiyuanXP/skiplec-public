-- skiplec:statement
-- Self-service account deletion keeps the account during a seven-day grace period;
-- session_version invalidates previously issued access tokens immediately.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS deletion_purge_after TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_users_deletion_purge_after
    ON users (deletion_purge_after) WHERE deletion_purge_after IS NOT NULL;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_users_deletion_requested_at
    ON users (deletion_requested_at) WHERE deletion_requested_at IS NOT NULL;

-- skiplec:statement
CREATE TABLE IF NOT EXISTS account_exports (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL UNIQUE,
    clerk_user_id TEXT NOT NULL,
    issuer TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL,
    file_name TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    manifest_version INTEGER NOT NULL DEFAULT 1,
    counts TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    download_token_hash TEXT,
    download_token_expires_at TIMESTAMPTZ,
    downloaded_at TIMESTAMPTZ
);

-- skiplec:statement
CREATE UNIQUE INDEX IF NOT EXISTS ix_account_exports_task_id
    ON account_exports (task_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_account_exports_clerk_user_id
    ON account_exports (clerk_user_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_account_exports_created_at
    ON account_exports (created_at);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_account_exports_user_created
    ON account_exports (clerk_user_id, created_at DESC);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_account_exports_expires_at
    ON account_exports (expires_at) WHERE expires_at IS NOT NULL;
