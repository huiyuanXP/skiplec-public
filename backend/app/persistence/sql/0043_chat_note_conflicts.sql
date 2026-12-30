-- skiplec:statement
CREATE TABLE IF NOT EXISTS chat_note_conflicts (
    clerk_user_id VARCHAR(256) NOT NULL,
    fingerprint VARCHAR(64) NOT NULL,
    PRIMARY KEY (clerk_user_id, fingerprint)
);

-- skiplec:statement
-- Capture file keys posted by cached clients since the first pending set was taken.
UPDATE chat_conversations SET legacy_note_state = 'pending'
WHERE legacy_note_state IS NULL
  AND (LOWER(note_id) LIKE '%.md' OR LOWER(note_id) LIKE '%.html')
  AND clerk_user_id IN (
      SELECT clerk_subject FROM users
      WHERE clerk_subject <> '' AND storage_owner_key <> ''
      GROUP BY clerk_subject HAVING COUNT(*) = 1
  );
