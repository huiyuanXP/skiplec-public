-- skiplec:statement
ALTER TABLE knowledge_note_scans
    ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;
