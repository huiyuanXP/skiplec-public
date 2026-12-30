-- skiplec:statement
-- Assistant replies can be liked or disliked with an optional one-line reason.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS feedback_rating TEXT;

-- skiplec:statement
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS feedback_reason TEXT;
