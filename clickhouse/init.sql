-- ClickHouse DDL for StockSense AI
-- Engine: ReplacingMergeTree so re-ingestion is idempotent.
-- ORDER BY puts the physical sort key first so per-ticker range scans are O(log n).

CREATE DATABASE IF NOT EXISTS stocksense;

-- ── OHLCV + indicators ────────────────────────────────────────────────────────
-- Column names match fetcher.py add_indicators() output exactly.
CREATE TABLE IF NOT EXISTS stocksense.ohlcv (
    ticker          LowCardinality(String),
    market          LowCardinality(String),      -- US | MY | HK
    date            Date,
    open            Float64,
    high            Float64,
    low             Float64,
    close           Float64,
    volume          UInt64,
    adj_close       Float64,
    -- technical indicators (all Nullable — absent during warm-up period)
    rsi             Nullable(Float64),
    macd            Nullable(Float64),
    macd_signal     Nullable(Float64),
    macd_hist       Nullable(Float64),
    sma_20          Nullable(Float64),
    sma_50          Nullable(Float64),
    bb_upper        Nullable(Float64),
    bb_mid          Nullable(Float64),
    bb_lower        Nullable(Float64),
    bb_width        Nullable(Float64),
    bb_pct_b        Nullable(Float64),
    ema_9           Nullable(Float64),
    ema_12          Nullable(Float64),
    ema_26          Nullable(Float64),
    atr_14          Nullable(Float64),
    roc_5           Nullable(Float64),
    roc_20          Nullable(Float64),
    volume_zscore   Nullable(Float64),
    daily_return    Nullable(Float64),
    return_5d       Nullable(Float64),
    price_vs_sma20  Nullable(Float64),
    golden_cross    Nullable(Int8),
    ingested_at     DateTime DEFAULT now()
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(date)
ORDER BY (market, ticker, date);

-- ── News sentiment ────────────────────────────────────────────────────────────
-- One row per headline. Aggregate score is stored per-row for easy GROUP BY queries.
CREATE TABLE IF NOT EXISTS stocksense.news_sentiment (
    ticker          LowCardinality(String),
    published_at    DateTime,
    headline        String,
    source          LowCardinality(String),
    sentiment       LowCardinality(String),      -- positive | neutral | negative
    score           Float64,                     -- signed: pos - neg probability
    ingested_at     DateTime DEFAULT now()
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(published_at)
ORDER BY (ticker, published_at, headline);

-- ── Backtest results ──────────────────────────────────────────────────────────
-- Append-only run history — lets you track model improvement over time.
CREATE TABLE IF NOT EXISTS stocksense.backtest_results (
    ticker              LowCardinality(String),
    run_at              DateTime,
    test_start          Date,
    test_end            Date,
    total_return        Float64,
    benchmark_return    Float64,
    alpha               Float64,
    sharpe_ratio        Float64,
    sortino_ratio       Float64,
    calmar_ratio        Float64,
    max_drawdown        Float64,
    win_rate            Float64,
    n_trades            UInt32,
    annualised_return   Float64,
    -- Which model bytes produced the row, and what they were fitted on. Without
    -- these three a synthetic-demo metric is indistinguishable from a real one.
    model_sha256        String DEFAULT '',
    model_source        LowCardinality(String) DEFAULT 'unknown',
    model_n_features    UInt32 DEFAULT 0
) ENGINE = ReplacingMergeTree(run_at)
ORDER BY (ticker, run_at);

-- ── Decision ledger ───────────────────────────────────────────────────────────
-- Append-only audit trail for every order the agent considered. Rejected
-- decisions are stored with the same detail as approved ones so judges can
-- replay what was blocked and why. ReplacingMergeTree dedupes retried writes.
CREATE TABLE IF NOT EXISTS stocksense.decision_ledger (
    decision_id         String,
    idempotency_key     String,
    event_type          LowCardinality(String),   -- decision | execution
    status              LowCardinality(String),   -- approved | rejected | submitted | filled | failed
    account_id          LowCardinality(String),
    ticker              LowCardinality(String),
    side                LowCardinality(String),   -- BUY | SELL
    quantity            Float64,
    price               Float64,
    notional            Float64,
    dry_run             UInt8,
    reason_codes        Array(String),
    checks              String,                   -- JSON array of evaluated checks
    strategy_id         LowCardinality(String),
    model_version       LowCardinality(String),
    feature_snapshot    String,                   -- JSON snapshot at decision time
    order_id            String,
    message             String,
    actor               LowCardinality(String),
    event_time          DateTime64(3, 'UTC'),
    ingested_at         DateTime DEFAULT now()
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (account_id, decision_id, event_type);

-- Equity snapshots backing the ops dashboard's P&L / equity curve.
-- Written on every /api/portfolio/summary read; one row per account poll.
CREATE TABLE IF NOT EXISTS stocksense.portfolio_snapshots (
    snapshot_id       String,
    account_id        LowCardinality(String),
    source            LowCardinality(String),
    equity            Float64,
    cash              Float64,
    market_value      Float64,
    day_pnl           Nullable(Float64),
    gross_exposure_pct Float64,
    position_count    UInt16,
    kill_switch_active UInt8,
    captured_at       DateTime64(3, 'UTC'),
    ingested_at       DateTime DEFAULT now()
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (account_id, captured_at, snapshot_id);

-- ── Useful cross-ticker views ────────────────────────────────────────────────
-- Rolling 30-day volatility (annualised) across all tickers.
-- Usage: SELECT * FROM stocksense.vol_30d WHERE date = today() ORDER BY ann_vol DESC
CREATE VIEW IF NOT EXISTS stocksense.vol_30d AS
SELECT
    ticker,
    market,
    date,
    round(
        stddevSamp(daily_return) OVER (
            PARTITION BY ticker ORDER BY date
            ROWS BETWEEN 29 PRECEDING AND CURRENT ROW
        ) * sqrt(252) * 100, 2
    ) AS ann_vol
FROM stocksense.ohlcv FINAL
WHERE daily_return IS NOT NULL;

-- Top momentum movers (20-day return).
-- Usage: SELECT * FROM stocksense.momentum_20d ORDER BY return_20d DESC LIMIT 50
CREATE VIEW IF NOT EXISTS stocksense.momentum_20d AS
SELECT
    ticker,
    market,
    round(
        (argMax(close, date) - argMin(close, date)) / argMin(close, date) * 100, 2
    ) AS return_20d,
    argMax(close, date)   AS last_price,
    argMax(volume, date)  AS last_volume
FROM stocksense.ohlcv FINAL
WHERE date >= today() - 21
GROUP BY ticker, market;
