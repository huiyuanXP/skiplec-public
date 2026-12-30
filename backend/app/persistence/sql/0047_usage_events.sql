-- skiplec:statement
-- One metered gateway call; call_id makes every write of the call idempotent.
CREATE TABLE IF NOT EXISTS usage_events (
    call_id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    plugin TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    endpoint TEXT NOT NULL DEFAULT '',
    capability TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    unit TEXT NOT NULL DEFAULT 'tokens',
    quantity NUMERIC(18, 3) NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    amount NUMERIC(18, 6) NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    estimated BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_usage_events_user_created_at
    ON usage_events (clerk_user_id, created_at);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_usage_events_task_id
    ON usage_events (task_id);

-- skiplec:statement
-- Per-page paper parse billing is gone: parsing is recorded at price 0.
ALTER TABLE platform_provider_config
    DROP COLUMN IF EXISTS paper_parse_price_per_page;

-- skiplec:statement
-- Existing usage charges stay visible in the grouped usage view. A gateway ledger
-- row keeps its call id, and ON CONFLICT makes the copy safe to run again.
INSERT INTO usage_events (
    call_id, clerk_user_id, purpose, plugin, provider, endpoint, capability, model, task_id, unit, quantity,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, amount, status, estimated, created_at
)
SELECT
    CASE
        WHEN tt.grant_key LIKE 'gateway:%' THEN substr(tt.grant_key, 9)
        WHEN tt.grant_key LIKE 'gateway_compat:%' THEN substr(tt.grant_key, 16)
        ELSE 'ledger:' || CAST(tt.id AS TEXT)
    END,
    u.clerk_subject, tt.transaction_type, '', '', '', '', COALESCE(tt.metadata->>'model', ''), NULL, 'tokens',
    COALESCE((tt.metadata->>'prompt_tokens')::int, 0) + COALESCE((tt.metadata->>'completion_tokens')::int, 0),
    COALESCE((tt.metadata->>'prompt_tokens')::int, 0),
    COALESCE((tt.metadata->>'completion_tokens')::int, 0),
    0, 0, -tt.amount, 'success', FALSE, tt.created_at
FROM token_transactions tt
JOIN users u ON tt.user_id = u.id
WHERE tt.amount < 0
  AND tt.transaction_type NOT IN ('admin_adjustment', 'gateway_compat_reserve')
ON CONFLICT (call_id) DO NOTHING;
