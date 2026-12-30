-- skiplec:statement
CREATE TABLE IF NOT EXISTS note_reading_progress (
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    furthest_permille INTEGER NOT NULL DEFAULT 0 CHECK (furthest_permille BETWEEN 0 AND 1000),
    linked_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, task_id)
);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS note_chapter_progress (
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    chapter_index INTEGER NOT NULL CHECK (chapter_index >= 0),
    title TEXT NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
    read_permille INTEGER NOT NULL DEFAULT 0 CHECK (read_permille BETWEEN 0 AND 1000),
    point_ids TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (clerk_user_id, task_id, chapter_index)
);
