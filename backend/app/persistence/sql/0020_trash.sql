-- skiplec:statement
-- Folders and courses keep their row while in the trash; deleted_at marks them.
ALTER TABLE note_folders ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- skiplec:statement
ALTER TABLE courses ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_note_folders_deleted_at
    ON note_folders (deleted_at) WHERE deleted_at IS NOT NULL;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_courses_deleted_at
    ON courses (deleted_at) WHERE deleted_at IS NOT NULL;

-- skiplec:statement
-- Notes live in object storage and need not have a task row, so their trash state is keyed by
-- (user, task id) instead of a column.
CREATE TABLE IF NOT EXISTS note_trash (
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, task_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_note_trash_deleted_at
    ON note_trash (deleted_at);
