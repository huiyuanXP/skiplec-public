-- skiplec:statement
ALTER TABLE knowledge_points
    ADD COLUMN IF NOT EXISTS aliases TEXT NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS source_url TEXT,
    ADD COLUMN IF NOT EXISTS definition_source TEXT NOT NULL DEFAULT 'user'
        CONSTRAINT knowledge_points_definition_source_check
        CHECK (definition_source IN ('user', 'note', 'wikipedia'));

-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_suggestions (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    term TEXT NOT NULL,
    term_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('memory', 'concept', 'procedure', 'design')),
    definition TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '[]',
    source_url TEXT,
    definition_source TEXT NOT NULL DEFAULT 'note' CHECK (definition_source IN ('user', 'note', 'wikipedia')),
    source_task_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'suggested' CHECK (state IN ('suggested', 'accepted', 'ignored')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_knowledge_suggestions_user_term UNIQUE (clerk_user_id, term_key)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_suggestions_user_created
    ON knowledge_suggestions (clerk_user_id, created_at, id);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_note_scans (
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    seen TEXT NOT NULL DEFAULT '{}',
    meanings TEXT NOT NULL DEFAULT '{}',
    pending TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, task_id)
);

-- skiplec:statement
-- Only auth_users provides a unique Clerk subject for the owner foreign key.
DO $$
BEGIN
    IF to_regclass('auth_users') IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid = 'knowledge_suggestions'::regclass
            AND conname = 'knowledge_suggestions_clerk_user_id_fkey'
        ) THEN
            ALTER TABLE knowledge_suggestions ADD FOREIGN KEY (clerk_user_id)
                REFERENCES auth_users (clerk_user_id) ON DELETE CASCADE;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid = 'knowledge_note_scans'::regclass
            AND conname = 'knowledge_note_scans_clerk_user_id_fkey'
        ) THEN
            ALTER TABLE knowledge_note_scans ADD FOREIGN KEY (clerk_user_id)
                REFERENCES auth_users (clerk_user_id) ON DELETE CASCADE;
        END IF;
    END IF;
END $$;

-- skiplec:statement
CREATE TABLE IF NOT EXISTS term_lookups (
    title_key TEXT NOT NULL,
    language TEXT NOT NULL,
    payload TEXT NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (title_key, language)
);
