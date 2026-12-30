-- skiplec:statement
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    clerk_issuer TEXT NOT NULL,
    clerk_subject TEXT NOT NULL,
    verified_email_normalized TEXT NOT NULL,
    storage_owner_key TEXT NOT NULL UNIQUE,
    balance NUMERIC(18, 6) NOT NULL DEFAULT 0 CHECK (balance >= 0),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'recovery_review', 'deleted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_users_clerk_identity UNIQUE (clerk_issuer, clerk_subject),
    CONSTRAINT ck_users_verified_email_normalized CHECK (
        verified_email_normalized <> ''
        AND verified_email_normalized = lower(btrim(verified_email_normalized))
    )
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_users_verified_email_normalized
    ON users (verified_email_normalized);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS token_transactions (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    amount NUMERIC(18, 6) NOT NULL,
    transaction_type TEXT NOT NULL,
    grant_key TEXT UNIQUE,
    provider_reference TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_token_transactions_user_created
    ON token_transactions (user_id, created_at DESC);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS processed_stripe_events (
    id UUID PRIMARY KEY,
    provider TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_hash TEXT,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_processed_stripe_events_provider_event UNIQUE (provider, event_id)
);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS runtime_tasks (
    task_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    task_type TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('queued', 'processing', 'succeeded', 'failed', 'cancelled')),
    workflow_execution_arn TEXT,
    input_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    result_payload JSONB,
    error_code TEXT,
    version BIGINT NOT NULL DEFAULT 0 CHECK (version >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_runtime_tasks_user_created
    ON runtime_tasks (user_id, created_at DESC);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS legacy_recovery_claims (
    id UUID PRIMARY KEY,
    verified_email_normalized TEXT NOT NULL,
    legacy_storage_owner_key TEXT NOT NULL UNIQUE,
    legacy_namespace TEXT NOT NULL,
    claim_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (claim_status IN ('pending', 'claimed', 'manual_review', 'rejected')),
    claimed_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    manual_review_reason TEXT,
    claimed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_legacy_claim_email_normalized CHECK (
        verified_email_normalized <> ''
        AND verified_email_normalized = lower(btrim(verified_email_normalized))
    )
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_legacy_recovery_claims_email
    ON legacy_recovery_claims (verified_email_normalized);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS legacy_paid_token_carryover (
    id UUID PRIMARY KEY,
    legacy_storage_owner_key TEXT NOT NULL UNIQUE,
    frozen_balance NUMERIC(18, 6) NOT NULL CHECK (frozen_balance >= 0),
    stripe_proof_identifiers JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(stripe_proof_identifiers) = 'array'),
    snapshot_at TIMESTAMPTZ NOT NULL,
    carryover_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (carryover_status IN ('pending', 'granted', 'manual_review', 'rejected')),
    claimed_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
    grant_key TEXT NOT NULL UNIQUE,
    granted_transaction_id UUID UNIQUE REFERENCES token_transactions(id) ON DELETE RESTRICT,
    granted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
