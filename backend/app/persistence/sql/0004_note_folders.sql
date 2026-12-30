-- skiplec:statement
CREATE TABLE IF NOT EXISTS note_folders (
    id UUID PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 256),
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_collapsed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_note_folders_clerk_user_sort
    ON note_folders (clerk_user_id, sort_order, created_at);
