-- skiplec:statement
CREATE TABLE IF NOT EXISTS courses (
    id UUID PRIMARY KEY,
    clerk_user_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 256),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_courses_clerk_user_sort
    ON courses (clerk_user_id, sort_order, created_at);

-- skiplec:statement
CREATE TABLE IF NOT EXISTS course_prerequisites (
    course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    prerequisite_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (course_id, prerequisite_id),
    CONSTRAINT ck_course_prerequisites_no_self_loop CHECK (course_id <> prerequisite_id)
);

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_course_prerequisites_prerequisite
    ON course_prerequisites (prerequisite_id);

-- skiplec:statement
ALTER TABLE note_folders
    ADD COLUMN IF NOT EXISTS course_id UUID REFERENCES courses(id) ON DELETE SET NULL;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_note_folders_course_id
    ON note_folders (course_id);

-- skiplec:statement
ALTER TABLE task_jobs
    ADD COLUMN IF NOT EXISTS course_id UUID REFERENCES courses(id) ON DELETE SET NULL;

-- skiplec:statement
CREATE INDEX IF NOT EXISTS ix_task_jobs_course_id
    ON task_jobs (course_id);
