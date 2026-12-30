-- skiplec:statement
-- One generated end-of-chapter quiz; `example` holds the worked example as JSON text.
CREATE TABLE IF NOT EXISTS quiz_sets (
    id UUID PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    chapter_index INTEGER CONSTRAINT quiz_sets_chapter_index_check CHECK (chapter_index IS NULL OR chapter_index >= 0),
    chapter_title TEXT NOT NULL,
    chapter_digest TEXT NOT NULL,
    placed_title TEXT NOT NULL,
    placed_digest TEXT NOT NULL,
    placed_outline TEXT NOT NULL,
    example TEXT,
    dropped INTEGER NOT NULL DEFAULT 0 CONSTRAINT quiz_sets_dropped_check CHECK (dropped >= 0),
    model TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_quiz_sets_clerk_user_task
    ON quiz_sets (clerk_user_id, task_id);

-- skiplec:statement
-- `options` and `key_points` are JSON text; `tolerance` is a decimal kept digit for digit as text.
CREATE TABLE IF NOT EXISTS quiz_questions (
    id UUID PRIMARY KEY,
    set_id UUID NOT NULL REFERENCES quiz_sets (id) ON DELETE CASCADE,
    clerk_user_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    stage TEXT NOT NULL CONSTRAINT quiz_questions_stage_check CHECK (stage IN ('completion', 'variation')),
    question_type TEXT NOT NULL
        CONSTRAINT quiz_questions_question_type_check CHECK (question_type IN ('choice', 'numeric', 'open')),
    stem TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    expected_answer TEXT NOT NULL,
    decimals INTEGER,
    tolerance TEXT,
    explanation TEXT NOT NULL,
    key_points TEXT NOT NULL DEFAULT '[]',
    source_sentence TEXT NOT NULL,
    source_start INTEGER NOT NULL,
    source_end INTEGER NOT NULL,
    point_id UUID REFERENCES knowledge_points (id) ON DELETE SET NULL,
    answered_at TIMESTAMPTZ,
    revealed_at TIMESTAMPTZ,
    user_answer TEXT,
    correct BOOLEAN,
    reason TEXT,
    error_cause TEXT CONSTRAINT quiz_questions_error_cause_check CHECK (
        error_cause IS NULL
        OR error_cause IN ('structural_gap', 'misunderstanding', 'application_error', 'metacognitive_error')
    ),
    feedback TEXT NOT NULL DEFAULT '',
    answer_id UUID REFERENCES knowledge_answers (id) ON DELETE SET NULL,
    CONSTRAINT ck_quiz_questions_cause_only_when_wrong
        CHECK (error_cause IS NULL OR (correct IS NOT NULL AND NOT correct)),
    CONSTRAINT ck_quiz_questions_closed_once CHECK (answered_at IS NULL OR revealed_at IS NULL),
    CONSTRAINT ck_quiz_questions_answer_complete
        CHECK (answered_at IS NULL OR (user_answer IS NOT NULL AND correct IS NOT NULL))
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_quiz_questions_set_id
    ON quiz_questions (set_id);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_quiz_questions_point_id
    ON quiz_questions (point_id);
