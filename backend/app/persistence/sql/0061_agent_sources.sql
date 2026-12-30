-- skiplec:statement
UPDATE task_jobs
SET result = jsonb_set(
    result,
    '{outline_review,provider}',
    to_jsonb('agent:' || (result->'outline_review'->>'provider'))
)
WHERE type = 'note_generation'
  AND jsonb_typeof(result) = 'object'
  AND jsonb_typeof(result->'outline_review') = 'object'
  AND result->'outline_review'->>'provider' IN ('claude', 'codex')
  AND NOT EXISTS (
      SELECT 1
      FROM llm_provider_configs p
      WHERE p.clerk_user_id = task_jobs.clerk_user_id
        AND p.provider_id = task_jobs.result->'outline_review'->>'provider'
  );

-- skiplec:statement
UPDATE task_jobs
SET result = jsonb_set(
    result,
    '{note_selection,provider}',
    to_jsonb('agent:' || (result->'note_selection'->>'provider'))
)
WHERE type = 'note_generation'
  AND jsonb_typeof(result) = 'object'
  AND jsonb_typeof(result->'note_selection') = 'object'
  AND result->'note_selection'->>'provider' IN ('claude', 'codex')
  AND NOT EXISTS (
      SELECT 1
      FROM llm_provider_configs p
      WHERE p.clerk_user_id = task_jobs.clerk_user_id
        AND p.provider_id = task_jobs.result->'note_selection'->>'provider'
  );

-- skiplec:statement
UPDATE task_jobs
SET result = jsonb_set(
    result,
    '{workflow,provider}',
    to_jsonb('agent:' || (result->'workflow'->>'provider'))
)
WHERE type = 'note_enrichment'
  AND jsonb_typeof(result) = 'object'
  AND jsonb_typeof(result->'workflow') = 'object'
  AND result->'workflow'->>'provider' IN ('claude', 'codex')
  AND NOT EXISTS (
      SELECT 1
      FROM llm_provider_configs p
      WHERE p.clerk_user_id = task_jobs.clerk_user_id
        AND p.provider_id = task_jobs.result->'workflow'->>'provider'
  );
