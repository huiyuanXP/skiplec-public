-- skiplec:statement
ALTER TABLE knowledge_points
    ADD COLUMN IF NOT EXISTS writer_type VARCHAR(16)
        CONSTRAINT knowledge_points_writer_type_check CHECK (writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')),
    ADD COLUMN IF NOT EXISTS writer_id VARCHAR(256),
    ADD COLUMN IF NOT EXISTS run_id VARCHAR(256),
    ADD COLUMN IF NOT EXISTS group_id VARCHAR(64);

-- skiplec:statement
ALTER TABLE knowledge_answers
    ADD COLUMN IF NOT EXISTS writer_type VARCHAR(16)
        CONSTRAINT knowledge_answers_writer_type_check CHECK (writer_type IS NULL OR writer_type IN ('user', 'run', 'plugin')),
    ADD COLUMN IF NOT EXISTS writer_id VARCHAR(256),
    ADD COLUMN IF NOT EXISTS run_id VARCHAR(256),
    ADD COLUMN IF NOT EXISTS group_id VARCHAR(64);
