-- skiplec:statement
ALTER TABLE runtime_tasks
    ADD COLUMN storage_namespace TEXT NOT NULL,
    ADD COLUMN source_artifact_path TEXT NOT NULL,
    ADD COLUMN result_artifact_path TEXT NOT NULL,
    ADD CONSTRAINT ck_runtime_tasks_storage_namespace CHECK (
        length(storage_namespace) <= 512
        AND storage_namespace ~ '^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$'
    ),
    ADD CONSTRAINT ck_runtime_tasks_source_artifact_path CHECK (
        length(source_artifact_path) <= 512
        AND source_artifact_path ~ '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$'
        AND source_artifact_path ~* '\.pdf$'
    ),
    ADD CONSTRAINT ck_runtime_tasks_result_artifact_path CHECK (
        length(result_artifact_path) <= 512
        AND result_artifact_path ~ '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$'
        AND result_artifact_path ~* '\.json$'
    ),
    ADD CONSTRAINT ck_runtime_tasks_distinct_artifact_paths CHECK (
        source_artifact_path <> result_artifact_path
    );
