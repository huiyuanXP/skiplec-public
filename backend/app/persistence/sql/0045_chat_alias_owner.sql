-- skiplec:statement
ALTER TABLE chat_note_conflicts ADD COLUMN IF NOT EXISTS owner VARCHAR(64);
