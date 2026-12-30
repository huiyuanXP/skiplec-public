-- skiplec:statement
-- A chapter can be marked complete by hand, overriding the computed completion until the mark is cleared.
ALTER TABLE note_chapter_progress ADD COLUMN IF NOT EXISTS manual_complete BOOLEAN NOT NULL DEFAULT FALSE;
