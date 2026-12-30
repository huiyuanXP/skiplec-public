-- skiplec:statement
ALTER TABLE note_reading_progress
    ADD COLUMN IF NOT EXISTS note_digest TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS chapters_digest TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS outline TEXT NOT NULL DEFAULT '[]';

-- skiplec:statement
-- Require a digest on every insert so an older report fails before updating the summaries.
ALTER TABLE note_reading_progress ALTER COLUMN note_digest DROP DEFAULT;

-- skiplec:statement
-- Only the initial summaries represent individual reads. Later summaries can combine several.
DO $$
BEGIN
    IF to_regclass('note_chapter_reads') IS NULL THEN
        CREATE TABLE note_chapter_reads (
            clerk_user_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            read_no INTEGER NOT NULL CHECK (read_no >= 0),
            chapter_index INTEGER CHECK (chapter_index >= 0),
            origin_digest TEXT NOT NULL DEFAULT '',
            read_permille INTEGER NOT NULL DEFAULT 0 CHECK (read_permille BETWEEN 0 AND 1000),
            manual_complete BOOLEAN NOT NULL DEFAULT FALSE,
            title TEXT NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
            digest TEXT NOT NULL DEFAULT '',
            outline TEXT NOT NULL DEFAULT '[]',
            PRIMARY KEY (clerk_user_id, task_id, read_no),
            FOREIGN KEY (clerk_user_id, task_id)
                REFERENCES note_reading_progress (clerk_user_id, task_id) ON DELETE CASCADE
        );
        INSERT INTO note_chapter_reads (clerk_user_id, task_id, read_no, chapter_index, read_permille, manual_complete)
        SELECT clerk_user_id, task_id, chapter_index, chapter_index, read_permille, manual_complete
        FROM note_chapter_progress
        WHERE read_permille > 0 OR manual_complete;
    END IF;
END $$;
