-- skiplec:statement
CREATE TABLE IF NOT EXISTS study_branch_trash (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    task_id TEXT,
    point_id UUID REFERENCES knowledge_points(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    name TEXT NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT ck_study_branch_owner CHECK ((task_id IS NULL) <> (point_id IS NULL)),
    CONSTRAINT uq_study_branch_note UNIQUE (clerk_user_id, task_id, node_id),
    CONSTRAINT uq_study_branch_point UNIQUE (clerk_user_id, point_id, node_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_study_branch_trash_deleted_at
    ON study_branch_trash (deleted_at);
