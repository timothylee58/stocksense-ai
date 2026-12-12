"""Explicit trained-serving coverage shared by the API and release inventory.

Quote selections, ingestion defaults and files on disk do not declare support.
This module deliberately imports no settings, model libraries or data clients.
"""
from __future__ import annotations

from pathlib import Path


PIPELINE_TICKERS = {
    "forecast": ("NVDA", "AAPL", "MSFT", "AMD", "GOOGL", "META", "AMZN", "TSLA"),
    "direction": ("NVDA",),
}

# Forecast: app.ml.predictor -> lstm + xgb_model (BUY/HOLD/SELL).
# Direction: xgboost_service / backtest_service (binary UP/DOWN JSON).
PIPELINE_ARTIFACTS = {
    "forecast": ("{ticker}_lstm.pt", "{ticker}_lstm_scaler.pkl", "{ticker}_xgb.pkl"),
    "direction": ("xgb_{ticker}.json",),
}


def normalize_ticker(ticker: str) -> str:
    """Normalize one US prefix without progressively accepting malformed symbols."""
    ticker = ticker.strip().upper()
    if ticker.startswith("US.") and ticker.count(".") == 1:
        return ticker[3:]
    return ticker


def artifact_names(pipeline: str, ticker: str) -> tuple[str, ...]:
    return tuple(template.format(ticker=ticker) for template in PIPELINE_ARTIFACTS[pipeline])


def invalid_artifacts(paths: tuple[Path, ...]) -> tuple[Path, ...]:
    """Metadata-only check. Loadability still requires the trusted target-image gate."""
    invalid = []
    for path in paths:
        try:
            valid = not path.is_symlink() and path.is_file() and path.stat().st_size > 0
        except OSError:
            valid = False
        if not valid:
            invalid.append(path)
    return tuple(invalid)


class ModelCoverageError(ValueError):
    """Safe public error: no filesystem paths, model internals or feature values."""

    def __init__(self, pipeline: str, ticker: str, *, unsupported: bool):
        message = (
            f"Trained {pipeline} coverage is not supported for {ticker}."
            if unsupported else f"The trained {pipeline} bundle for {ticker} is unavailable."
        )
        super().__init__(message)
        self.status_code = 404 if unsupported else 503
        self.detail = {
            "code": "UNSUPPORTED_MODEL_COVERAGE" if unsupported else "MODEL_BUNDLE_UNAVAILABLE",
            "pipeline": pipeline,
            "ticker": ticker,
            "message": message,
        }


class ModelInputError(ValueError):
    """Unusable inference data, without exposing feature names, values or paths."""

    def __init__(self, pipeline: str, ticker: str):
        message = f"Usable input data for the trained {pipeline} for {ticker} is unavailable."
        super().__init__(message)
        self.status_code = 503
        self.detail = {
            "code": "MODEL_INPUT_UNAVAILABLE",
            "pipeline": pipeline,
            "ticker": ticker,
            "message": message,
        }


def require_model_bundle(models_dir: str | Path, pipeline: str, ticker: str) -> str:
    """Reject unsupported or incomplete serving requests before cache/data access."""
    ticker = normalize_ticker(ticker)
    if ticker not in PIPELINE_TICKERS[pipeline]:
        raise ModelCoverageError(pipeline, ticker, unsupported=True)
    paths = tuple(Path(models_dir) / name for name in artifact_names(pipeline, ticker))
    if invalid_artifacts(paths):
        raise ModelCoverageError(pipeline, ticker, unsupported=False)
    return ticker


def coverage_metadata(models_dir: str | Path) -> dict:
    """Frontend contract: declared support and file readiness, not proof of loading."""
    pipelines = {}
    for pipeline, tickers in PIPELINE_TICKERS.items():
        available = []
        for ticker in tickers:
            paths = tuple(Path(models_dir) / name for name in artifact_names(pipeline, ticker))
            if not invalid_artifacts(paths):
                available.append(ticker)
        pipelines[pipeline] = {
            "supported_tickers": list(tickers),
            "available_tickers": available,
        }
    return {"schema_version": 1, "availability_check": "files-only", "pipelines": pipelines}
