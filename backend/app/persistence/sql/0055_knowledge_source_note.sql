-- skiplec:statement
ALTER TABLE knowledge_points
    ADD COLUMN IF NOT EXISTS source_task_id TEXT,
    ADD COLUMN IF NOT EXISTS explanation_key UUID NOT NULL DEFAULT gen_random_uuid();
