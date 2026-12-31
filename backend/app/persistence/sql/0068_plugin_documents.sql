-- skiplec:statement
-- The artifact head owns the content. Only explicit deletions and purge claims are stored here.
CREATE TABLE IF NOT EXISTS plugin_documents (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    kind VARCHAR(128) NOT NULL,
    key VARCHAR(128) NOT NULL,
    name VARCHAR(256) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TIMESTAMPTZ,
    CONSTRAINT uq_plugin_documents_user_kind_key UNIQUE (clerk_user_id, kind, key)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_plugin_documents_deleted_at ON plugin_documents (deleted_at);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS plugin_document_links (
    document_id TEXT NOT NULL REFERENCES plugin_documents (id) ON DELETE CASCADE,
    target_type VARCHAR(16) NOT NULL
        CONSTRAINT plugin_document_links_target_type_check CHECK (target_type IN ('note', 'point', 'course')),
    target_id VARCHAR(256) NOT NULL,
    merged_from VARCHAR(256),
    PRIMARY KEY (document_id, target_type, target_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_plugin_document_links_target ON plugin_document_links (target_type, target_id);
