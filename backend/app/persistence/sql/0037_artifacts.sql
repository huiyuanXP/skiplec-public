-- skiplec:statement
-- Immutable artifact versions registered for each task workspace; content lives in object storage.
CREATE TABLE IF NOT EXISTS artifacts (
    id VARCHAR(64) PRIMARY KEY,
    workspace TEXT NOT NULL,
    kind VARCHAR(128) NOT NULL,
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    content_ref JSONB,
    schema_version INTEGER NOT NULL,
    status VARCHAR(16) NOT NULL CHECK (status IN ('staged', 'accepted', 'rejected', 'superseded')),
    validation_report JSONB,
    producer TEXT,
    input_lineage JSONB,
    params_hash VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE UNIQUE INDEX IF NOT EXISTS uq_artifacts_workspace_kind_key_version
    ON artifacts (workspace, kind, key, version);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_artifacts_workspace_kind_key
    ON artifacts (workspace, kind, key);

-- skiplec:statement
-- One head row per (workspace, kind, key) points at the current accepted version.
CREATE TABLE IF NOT EXISTS artifact_heads (
    workspace TEXT NOT NULL,
    kind VARCHAR(128) NOT NULL,
    key TEXT NOT NULL,
    artifact_id VARCHAR(64) NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace, kind, key)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_artifact_heads_workspace_kind
    ON artifact_heads (workspace, kind);
