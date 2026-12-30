-- skiplec:statement
-- Imported cards carry the course they were imported into and their Anki-style tags.
ALTER TABLE knowledge_points ADD COLUMN IF NOT EXISTS course_id TEXT;

-- skiplec:statement
ALTER TABLE knowledge_points
    ADD COLUMN IF NOT EXISTS tags TEXT NOT NULL DEFAULT ''
    CONSTRAINT knowledge_points_tags_check CHECK (char_length(tags) <= 512);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_points_clerk_user_course
    ON knowledge_points (clerk_user_id, course_id);

-- skiplec:statement
-- One row per graded review-session card; the id is the presentation id that makes a repeat submit idempotent.
CREATE TABLE IF NOT EXISTS knowledge_reviews (
    id TEXT PRIMARY KEY,
    point_id UUID REFERENCES knowledge_points (id) ON DELETE SET NULL,
    clerk_user_id TEXT NOT NULL,
    grade TEXT NOT NULL CONSTRAINT knowledge_reviews_grade_check CHECK (grade IN ('again', 'hard', 'good', 'easy')),
    reviewed_at TIMESTAMPTZ NOT NULL,
    review_step INTEGER NOT NULL CONSTRAINT knowledge_reviews_step_check CHECK (review_step >= 0),
    next_review_at TIMESTAMPTZ,
    was_new BOOLEAN NOT NULL DEFAULT FALSE
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_reviews_clerk_user_reviewed
    ON knowledge_reviews (clerk_user_id, reviewed_at);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_reviews_point_id
    ON knowledge_reviews (point_id);
