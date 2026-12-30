-- skiplec:statement
-- Administrator-managed per-page paper parse price; NULL keeps the environment seed.
ALTER TABLE platform_provider_config
    ADD COLUMN IF NOT EXISTS paper_parse_price_per_page DOUBLE PRECISION;
