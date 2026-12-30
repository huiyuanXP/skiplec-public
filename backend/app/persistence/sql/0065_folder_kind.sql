-- skiplec:statement
-- Note and paper folders share this table; kind separates their rows.
ALTER TABLE note_folders
    ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'note';

-- skiplec:statement
ALTER TABLE note_folders
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

-- skiplec:statement
ALTER TABLE note_folders DROP CONSTRAINT IF EXISTS ck_note_folders_kind;

-- skiplec:statement
ALTER TABLE note_folders
    ADD CONSTRAINT ck_note_folders_kind CHECK (kind IN ('note', 'paper'));
