-- skiplec:statement
-- Reconcile previous paper ids and document filenames against authenticated storage.
UPDATE chat_conversations SET legacy_note_state = 'pending'
WHERE legacy_note_state IS NULL AND note_id IS NOT NULL
  AND clerk_user_id IN (
      SELECT clerk_subject FROM users
      WHERE clerk_subject <> '' AND storage_owner_key <> ''
      GROUP BY clerk_subject HAVING COUNT(*) = 1
  );
