-- skiplec:statement
CREATE TABLE IF NOT EXISTS access_tokens (
    id VARCHAR(64) PRIMARY KEY,
    clerk_user_id VARCHAR(256) NOT NULL,
    kind VARCHAR(16) NOT NULL CONSTRAINT access_tokens_kind_check CHECK (kind IN ('personal', 'run')),
    name VARCHAR(120) NOT NULL,
    token_hash VARCHAR(64) NOT NULL UNIQUE,
    scopes JSONB NOT NULL,
    write_tier VARCHAR(16) NOT NULL CONSTRAINT access_tokens_write_tier_check CHECK (write_tier IN ('read', 'propose', 'auto')),
    workspace VARCHAR(1024),
    run_id VARCHAR(64),
    execution_id VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    CONSTRAINT access_tokens_run_check CHECK (
        kind <> 'run' OR (workspace IS NOT NULL AND run_id IS NOT NULL
                          AND execution_id IS NOT NULL AND expires_at IS NOT NULL)
    )
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_access_tokens_clerk_user_id ON access_tokens (clerk_user_id);
