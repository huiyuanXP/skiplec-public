-- skiplec:statement
-- Knowledge points keep their row while in the trash; deleted_at marks them.
ALTER TABLE knowledge_points ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_points_deleted_at
    ON knowledge_points (deleted_at) WHERE deleted_at IS NOT NULL;
