-- skiplec:statement
CREATE TABLE note_search_documents (
    username VARCHAR(256) NOT NULL,
    task_id VARCHAR(256) NOT NULL,
    file_name VARCHAR(512) NOT NULL,
    title VARCHAR(512) NOT NULL,
    note_type VARCHAR(16) NOT NULL,
    content TEXT NOT NULL,
    search_text TEXT NOT NULL,
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    dirty BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (username, task_id)
);
-- skiplec:statement
CREATE TABLE note_search_states (
    username VARCHAR(256) PRIMARY KEY,
    ready BOOLEAN NOT NULL DEFAULT FALSE
);
-- skiplec:statement
CREATE EXTENSION IF NOT EXISTS pg_trgm;
-- skiplec:statement
CREATE INDEX ix_note_search_documents_text ON note_search_documents USING gin (search_text gin_trgm_ops);
