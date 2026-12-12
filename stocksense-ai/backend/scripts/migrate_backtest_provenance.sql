-- Apply to an already-initialised database: docker-entrypoint-initdb.d only runs
-- on an empty data directory, so the new columns in clickhouse/init.sql never
-- reach an existing container.
ALTER TABLE stocksense.backtest_results
    ADD COLUMN IF NOT EXISTS model_sha256 String DEFAULT '',
    ADD COLUMN IF NOT EXISTS model_source LowCardinality(String) DEFAULT 'unknown',
    ADD COLUMN IF NOT EXISTS model_n_features UInt32 DEFAULT 0;
