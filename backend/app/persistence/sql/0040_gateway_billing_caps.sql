-- skiplec:statement
-- The hosted platform provider caps model output tokens per administrator configuration.
ALTER TABLE platform_provider_config
    ADD COLUMN IF NOT EXISTS max_output_tokens INTEGER NOT NULL DEFAULT 32768;

-- skiplec:statement
-- Gateway reservation rows store the estimated prompt count alongside the
-- conservative reservation bound so reclaim charges the realistic estimate.
ALTER TABLE token_transactions
    ADD COLUMN IF NOT EXISTS metadata JSONB;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_token_transactions_gateway_compat_reserve_created_at
    ON token_transactions (created_at)
    WHERE transaction_type = 'gateway_compat_reserve';
