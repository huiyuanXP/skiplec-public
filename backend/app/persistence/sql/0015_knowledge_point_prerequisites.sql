-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_point_prerequisites (
    point_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    prerequisite_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (point_id, prerequisite_id),
    CONSTRAINT ck_knowledge_point_prerequisites_no_self_loop CHECK (point_id <> prerequisite_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_point_prerequisites_prerequisite
    ON knowledge_point_prerequisites (prerequisite_id);
