-- skiplec:statement
-- Held until the commit, so an edge saved while this runs is copied or fails, never lost.
LOCK TABLE knowledge_point_prerequisites IN ACCESS EXCLUSIVE MODE;

-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_relations (
    from_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    to_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    source TEXT NOT NULL,
    confidence INTEGER,
    quote TEXT,
    quote_task_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (from_id, to_id, kind),
    CONSTRAINT ck_knowledge_relations_no_self_loop CHECK (from_id <> to_id),
    CONSTRAINT ck_knowledge_relations_kind CHECK (kind IN ('prerequisite', 'contains', 'similar')),
    CONSTRAINT ck_knowledge_relations_state CHECK (state IN ('suggested', 'accepted', 'rejected')),
    CONSTRAINT ck_knowledge_relations_source CHECK (source IN ('manual', 'model')),
    -- UUIDs compare by their bytes, which is the order of their lowercase text.
    CONSTRAINT ck_knowledge_relations_similar_order CHECK (kind <> 'similar' OR from_id < to_id),
    CONSTRAINT ck_knowledge_relations_confidence CHECK (confidence BETWEEN 0 AND 100),
    CONSTRAINT ck_knowledge_relations_quote CHECK (length(quote) BETWEEN 1 AND 500),
    CONSTRAINT ck_knowledge_relations_provenance CHECK (
        (source = 'model' AND confidence IS NOT NULL AND quote IS NOT NULL AND quote_task_id IS NOT NULL)
        OR (source = 'manual' AND confidence IS NULL AND quote IS NULL AND quote_task_id IS NULL)
    )
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_relations_to_id
    ON knowledge_relations (to_id);

-- skiplec:statement
-- Relations the user deleted, restorable for the retention window.
CREATE TABLE IF NOT EXISTS knowledge_relation_trash (
    id TEXT PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    from_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    to_id UUID NOT NULL REFERENCES knowledge_points(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    confidence INTEGER,
    quote TEXT,
    quote_task_id TEXT,
    name TEXT NOT NULL,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_relation_trash_clerk_user_id
    ON knowledge_relation_trash (clerk_user_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_relation_trash_from_id
    ON knowledge_relation_trash (from_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_relation_trash_to_id
    ON knowledge_relation_trash (to_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_relation_trash_deleted_at
    ON knowledge_relation_trash (deleted_at);

-- skiplec:statement
-- Every stored prerequisite edge was drawn by its user.
INSERT INTO knowledge_relations (from_id, to_id, kind, state, source, created_at, updated_at)
SELECT prerequisite_id, point_id, 'prerequisite', 'accepted', 'manual', created_at, created_at
FROM knowledge_point_prerequisites;

-- skiplec:statement
DROP TABLE knowledge_point_prerequisites;
