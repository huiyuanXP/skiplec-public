-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_points (
    id UUID PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    term TEXT NOT NULL CHECK (char_length(btrim(term)) BETWEEN 1 AND 256),
    term_key TEXT NOT NULL CHECK (char_length(term_key) BETWEEN 1 AND 1024),
    kind TEXT NOT NULL DEFAULT 'concept' CHECK (kind IN ('memory', 'concept', 'procedure', 'design')),
    definition TEXT NOT NULL DEFAULT '' CHECK (char_length(definition) <= 2000),
    mastery INTEGER NOT NULL DEFAULT 0 CHECK (mastery BETWEEN 0 AND 100),
    mastery_source TEXT NOT NULL DEFAULT 'computed' CHECK (mastery_source IN ('computed', 'manual')),
    reset_at TIMESTAMPTZ,
    review_step INTEGER NOT NULL DEFAULT -1,
    next_review_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_knowledge_points_user_term UNIQUE (clerk_user_id, term_key)
);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS knowledge_answers (
    id UUID PRIMARY KEY,
    point_id UUID NOT NULL REFERENCES knowledge_points (id) ON DELETE CASCADE,
    clerk_user_id TEXT NOT NULL,
    question_type TEXT NOT NULL CHECK (question_type IN ('choice', 'numeric', 'open')),
    stem TEXT NOT NULL,
    expected_answer TEXT NOT NULL,
    user_answer TEXT NOT NULL,
    correct BOOLEAN NOT NULL,
    grade TEXT NOT NULL CHECK (grade IN ('again', 'hard', 'good', 'easy')),
    error_cause TEXT CHECK (
        error_cause IS NULL
        OR error_cause IN ('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')
    ),
    task_id TEXT,
    source_sentence TEXT,
    source_start INTEGER,
    source_end INTEGER,
    fingerprint TEXT NOT NULL,
    answered_at TIMESTAMPTZ NOT NULL,
    CONSTRAINT ck_knowledge_answers_cause_only_when_wrong CHECK (error_cause IS NULL OR NOT correct)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_answers_point_answered
    ON knowledge_answers (point_id, answered_at);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_knowledge_answers_clerk_user_id
    ON knowledge_answers (clerk_user_id);
