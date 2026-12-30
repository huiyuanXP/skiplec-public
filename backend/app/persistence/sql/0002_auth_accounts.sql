-- skiplec:statement
ALTER TABLE users
    ADD COLUMN display_name TEXT,
    ADD COLUMN role TEXT NOT NULL DEFAULT 'user',
    ADD COLUMN setup_completed_at TIMESTAMPTZ,
    ADD CONSTRAINT ck_users_role CHECK (role IN ('user', 'admin')),
    ADD CONSTRAINT ck_users_setup_state CHECK (
        (setup_completed_at IS NULL AND display_name IS NULL)
        OR (
            setup_completed_at IS NOT NULL
            AND display_name IS NOT NULL
            AND display_name = btrim(display_name)
            AND char_length(display_name) BETWEEN 1 AND 64
        )
    );
