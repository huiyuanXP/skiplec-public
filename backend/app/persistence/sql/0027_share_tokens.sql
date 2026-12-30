-- skiplec:statement
ALTER TABLE note_shares
    ADD COLUMN IF NOT EXISTS token VARCHAR(64),
    ADD COLUMN IF NOT EXISTS visit_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_visited_at TIMESTAMPTZ;

-- skiplec:statement
UPDATE note_shares SET token = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
WHERE token IS NULL;

-- skiplec:statement
ALTER TABLE note_shares ALTER COLUMN token SET NOT NULL;

-- skiplec:statement
CREATE UNIQUE INDEX IF NOT EXISTS ix_note_shares_token ON note_shares(token);
