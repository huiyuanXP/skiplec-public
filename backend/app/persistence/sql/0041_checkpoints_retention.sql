-- skiplec:statement
-- Every artifact write records one operation checkpoint in the same transaction.
CREATE TABLE IF NOT EXISTS op_records (
    id VARCHAR(64) PRIMARY KEY,
    workspace TEXT NOT NULL,
    artifact_id VARCHAR(64) NOT NULL,
    artifact_kind VARCHAR(128) NOT NULL,
    artifact_key TEXT NOT NULL,
    version_before INTEGER,
    version_after INTEGER NOT NULL,
    writer_type VARCHAR(16) NOT NULL
        CONSTRAINT op_records_writer_type_check CHECK (writer_type IN ('user', 'run', 'plugin')),
    writer_id TEXT NOT NULL,
    run_id TEXT,
    group_id VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_op_records_workspace_created
    ON op_records (workspace, created_at);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_op_records_group_id
    ON op_records (group_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_op_records_artifact_id
    ON op_records (artifact_id);

-- skiplec:statement
-- One-time data migration markers per workspace.
CREATE TABLE IF NOT EXISTS workspace_migrations (
    workspace TEXT NOT NULL,
    name VARCHAR(128) NOT NULL,
    migrated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace, name)
);

-- skiplec:statement
-- Voided answers stay as history but stop counting toward mastery.
ALTER TABLE knowledge_answers ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;

-- skiplec:statement
-- Per-user storage quota; NULL falls back to the 1 GiB default.
DO $$
BEGIN
    IF to_regclass('users') IS NOT NULL THEN
        ALTER TABLE users ADD COLUMN IF NOT EXISTS storage_quota_bytes BIGINT;
    END IF;
END $$;
