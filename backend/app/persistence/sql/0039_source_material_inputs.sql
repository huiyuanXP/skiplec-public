-- skiplec:statement
-- Combined uploads store their slides and recording under the canonical input fields.
UPDATE task_jobs
SET result = jsonb_set(
    result #- '{inputs,slides_keys}',
    '{inputs,keys}',
    result #> '{inputs,slides_keys}',
    true
)
WHERE jsonb_typeof(result -> 'inputs') = 'object'
  AND jsonb_typeof(result #> '{inputs,slides_keys}') = 'array'
  AND NOT ((result -> 'inputs') ? 'keys');

-- skiplec:statement
UPDATE task_jobs
SET result = result #- '{inputs,slides_keys}'
WHERE jsonb_typeof(result -> 'inputs') = 'object'
  AND (result -> 'inputs') ? 'slides_keys'
  AND (result -> 'inputs') ? 'keys';

-- skiplec:statement
UPDATE task_jobs
SET result = jsonb_set(
    result #- '{inputs,recording_key}',
    '{inputs,file_key}',
    result #> '{inputs,recording_key}',
    true
)
WHERE jsonb_typeof(result -> 'inputs') = 'object'
  AND jsonb_typeof(result #> '{inputs,recording_key}') = 'string'
  AND NOT ((result -> 'inputs') ? 'file_key');

-- skiplec:statement
UPDATE task_jobs
SET result = result #- '{inputs,recording_key}'
WHERE jsonb_typeof(result -> 'inputs') = 'object'
  AND (result -> 'inputs') ? 'recording_key'
  AND (result -> 'inputs') ? 'file_key';
