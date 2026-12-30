-- skiplec:statement
CREATE TABLE IF NOT EXISTS agent_turns (
    id VARCHAR(64) PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL,
    conversation_id TEXT REFERENCES chat_conversations(id) ON DELETE CASCADE,
    clerk_user_id VARCHAR(256) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    provider VARCHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL CONSTRAINT agent_turns_status_check
        CHECK (status IN ('queued', 'running', 'completed', 'stopped', 'failed')),
    owner VARCHAR(128),
    lost BOOLEAN NOT NULL DEFAULT FALSE,
    request JSONB NOT NULL,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMPTZ,
    heartbeat_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ
);

-- skiplec:statement
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_turns_active_session
    ON agent_turns (session_id) WHERE status IN ('queued', 'running');

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_agent_turns_lost_session ON agent_turns (session_id) WHERE lost;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_agent_turns_conversation_id ON agent_turns (conversation_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_agent_turns_clerk_user_id ON agent_turns (clerk_user_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_agent_turns_finished_at ON agent_turns (finished_at);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS agent_turn_events (
    turn_id VARCHAR(64) REFERENCES agent_turns(id) ON DELETE CASCADE,
    seq INTEGER,
    event JSONB NOT NULL,
    PRIMARY KEY (turn_id, seq)
);

-- skiplec:statement
ALTER TABLE access_tokens
    ADD COLUMN IF NOT EXISTS workspaces JSONB,
    DROP CONSTRAINT IF EXISTS access_tokens_kind_check,
    DROP CONSTRAINT IF EXISTS access_tokens_session_check,
    ADD CONSTRAINT access_tokens_kind_check CHECK (kind IN ('personal', 'run', 'session')),
    ADD CONSTRAINT access_tokens_session_check CHECK (
        kind <> 'session' OR (workspaces IS NOT NULL AND run_id IS NOT NULL AND expires_at IS NOT NULL)
    );
