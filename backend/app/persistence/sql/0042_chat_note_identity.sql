-- skiplec:statement
-- Authenticated storage access completes the one-time scan for each unambiguous owner.
DO $migration$
BEGIN
    ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS legacy_note_state VARCHAR(10);
    UPDATE chat_conversations
    SET legacy_note_state = 'pending'
    WHERE legacy_note_state IS NULL
      AND (LOWER(note_id) LIKE '%.md' OR LOWER(note_id) LIKE '%.html')
      AND clerk_user_id IN (
          SELECT clerk_subject FROM users
          WHERE clerk_subject <> '' AND storage_owner_key <> ''
          GROUP BY clerk_subject HAVING COUNT(*) = 1
      );
END
$migration$;
