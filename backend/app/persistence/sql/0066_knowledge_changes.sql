-- skiplec:statement
-- Undo records for knowledge point edits and merges; entries expire after seven days.
CREATE TABLE IF NOT EXISTS knowledge_changes (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    kind TEXT NOT NULL
        CONSTRAINT knowledge_changes_kind_check CHECK (kind IN ('edit', 'merge')),
    name TEXT NOT NULL,
    payload TEXT NOT NULL,
    writer_type VARCHAR(16)
        CONSTRAINT knowledge_changes_writer_type_check CHECK (writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')),
    writer_id VARCHAR(256),
    run_id VARCHAR(256),
    group_id VARCHAR(64),
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_changes_user_kind_deleted
    ON knowledge_changes (clerk_user_id, kind, deleted_at);
