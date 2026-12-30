-- skiplec:statement
-- A NULL model_ids means "no user-managed model list" (state-only rows keep following the
-- environment defaults); an explicit empty list means the user cleared the model selection.
ALTER TABLE llm_provider_configs ALTER COLUMN model_ids DROP NOT NULL;

-- skiplec:statement
ALTER TABLE llm_provider_configs ALTER COLUMN model_ids DROP DEFAULT;
