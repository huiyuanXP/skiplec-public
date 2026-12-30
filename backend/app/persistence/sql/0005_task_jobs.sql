-- skiplec:statement
CREATE TABLE IF NOT EXISTS task_jobs (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    folder_id UUID REFERENCES note_folders(id) ON DELETE SET NULL,
    note_sort_order INTEGER NOT NULL DEFAULT 0,
    shared_source_task_id TEXT,
    model TEXT NOT NULL DEFAULT '',
    original_filename TEXT NOT NULL DEFAULT '',
    short_id TEXT,
    display_name TEXT,
    progress INTEGER NOT NULL DEFAULT 0,
    current_step TEXT,
    error_message TEXT,
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_task_jobs_clerk_user_created
    ON task_jobs (clerk_user_id, created_at DESC);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_task_jobs_clerk_user_status
    ON task_jobs (clerk_user_id, status);
