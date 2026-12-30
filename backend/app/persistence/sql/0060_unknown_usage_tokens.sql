-- skiplec:statement
ALTER TABLE usage_events
    ALTER COLUMN input_tokens DROP NOT NULL,
    ALTER COLUMN input_tokens DROP DEFAULT,
    ALTER COLUMN output_tokens DROP NOT NULL,
    ALTER COLUMN output_tokens DROP DEFAULT,
    ALTER COLUMN cache_read_tokens DROP NOT NULL,
    ALTER COLUMN cache_read_tokens DROP DEFAULT,
    ALTER COLUMN cache_write_tokens DROP NOT NULL,
    ALTER COLUMN cache_write_tokens DROP DEFAULT;
