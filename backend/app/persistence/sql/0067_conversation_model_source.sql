-- skiplec:statement
-- A conversation remembers the source of its model and the thinking effort it last used.
ALTER TABLE chat_conversations
    ADD COLUMN IF NOT EXISTS provider VARCHAR(128);

-- skiplec:statement
ALTER TABLE chat_conversations
    ADD COLUMN IF NOT EXISTS thinking VARCHAR(32);

-- skiplec:statement
-- Sources carry a provider id or an endpoint id, which can be longer than the old 32-character column.
ALTER TABLE chat_messages
    ALTER COLUMN provider TYPE VARCHAR(128);

-- skiplec:statement
-- Prefer the source of the conversation's latest message that used the same model.
UPDATE chat_conversations AS c
SET provider = (
    SELECT m.provider
    FROM chat_messages AS m
    WHERE m.conversation_id = c.id
      AND m.clerk_user_id = c.clerk_user_id
      AND m.model = c.model
      AND m.provider IS NOT NULL
      AND m.provider <> ''
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
)
WHERE c.provider IS NULL
  AND c.model IS NOT NULL
  AND c.model <> '';

-- skiplec:statement
-- Otherwise infer the endpoint that lists the model: the default endpoint first, then the endpoint list order.
UPDATE chat_conversations AS c
SET provider = (
    SELECT p.provider_id
    FROM llm_provider_configs AS p
    WHERE p.clerk_user_id = c.clerk_user_id
      AND p.deleted_at IS NULL
      AND p.model_ids IS NOT NULL
      AND jsonb_typeof(p.model_ids) = 'array'
      AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(p.model_ids) AS listed(model_id)
          WHERE listed.model_id = c.model
      )
    ORDER BY p.is_active DESC,
             (p.sort_order IS NULL),
             COALESCE(p.sort_order, 0),
             p.created_at,
             p.id
    LIMIT 1
)
WHERE c.provider IS NULL
  AND c.model IS NOT NULL
  AND c.model <> '';
