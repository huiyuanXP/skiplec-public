-- skiplec:statement
ALTER TABLE task_jobs
    ADD COLUMN IF NOT EXISTS note_pinned BOOLEAN NOT NULL DEFAULT FALSE;

-- skiplec:statement
ALTER TABLE note_search_documents
    ADD COLUMN IF NOT EXISTS modified_at BIGINT NOT NULL DEFAULT 0;
