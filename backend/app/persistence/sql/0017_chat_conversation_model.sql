-- skiplec:statement
ALTER TABLE chat_conversations
    ADD COLUMN IF NOT EXISTS model TEXT;
