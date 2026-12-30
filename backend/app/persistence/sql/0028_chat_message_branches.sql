-- skiplec:statement
-- Chat messages form a tree: each message names the message it answers. Older linear
-- conversations get each message's predecessor as its parent, once.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS parent_id TEXT;

-- skiplec:statement
-- Build the branch lookup index before the backfill so the update does not wait on a later build.
CREATE INDEX IF NOT EXISTS ix_chat_messages_conv_parent
    ON chat_messages (conversation_id, parent_id);

-- skiplec:statement
-- One window pass links every historical row to its predecessor in the same conversation.
WITH predecessor AS (
    SELECT id, LAG(id) OVER (PARTITION BY conversation_id ORDER BY created_at ASC, id ASC) AS previous_id
    FROM chat_messages
)
UPDATE chat_messages AS message
SET parent_id = predecessor.previous_id
FROM predecessor
WHERE message.id = predecessor.id
  AND message.parent_id IS NULL
  AND predecessor.previous_id IS NOT NULL;
