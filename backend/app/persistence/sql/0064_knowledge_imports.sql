-- skiplec:statement
-- One receipt per confirmed card import; replaying the same import returns the stored result.
CREATE TABLE IF NOT EXISTS knowledge_imports (
    clerk_user_id VARCHAR(256) NOT NULL,
    import_id VARCHAR(64) NOT NULL,
    request_digest TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, import_id)
);
