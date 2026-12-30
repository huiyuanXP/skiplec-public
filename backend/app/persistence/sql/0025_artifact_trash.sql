-- skiplec:statement
-- File-backed artifacts (cheat sheets, Vibe Study explanations, paper translations) keep their
-- files while a marker row in this table holds them in the trash.
CREATE TABLE IF NOT EXISTS artifact_trash (
    clerk_user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    name TEXT NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (clerk_user_id, kind, item_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_artifact_trash_deleted_at
    ON artifact_trash (deleted_at);
