from fastapi import APIRouter, HTTPException
from app.core.config import get_settings
from app.core.model_coverage import (
    ModelCoverageError, ModelInputError, coverage_metadata, normalize_ticker, require_model_bundle,
)
from app.ml.predictor import run_prediction

router = APIRouter()


@router.get("/predict/coverage")
async def model_coverage():
    """Declared trained support and file readiness; never loads model artifacts."""
    return coverage_metadata(get_settings().models_dir)


@router.get("/predict/{ticker}")
async def predict(ticker: str):
    try:
        ticker = require_model_bundle(get_settings().models_dir, "forecast", ticker)
        return await run_prediction(ticker)
    except (ModelCoverageError, ModelInputError) as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail) from e
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Prediction failed: {e}")


@router.get("/predict/batch/{tickers}")
async def predict_batch(tickers: str):
    """Comma-separated list of tickers, e.g. AAPL,NVDA,MSFT"""
    ticker_list = [normalize_ticker(t) for t in tickers.split(",") if t.strip()][:10]
    results = {}
    for ticker in ticker_list:
        try:
            ticker = require_model_bundle(get_settings().models_dir, "forecast", ticker)
            results[ticker] = await run_prediction(ticker)
        except (ModelCoverageError, ModelInputError) as e:
            results[ticker] = {"error": e.detail, "status_code": e.status_code}
        except Exception as e:
            results[ticker] = {"error": str(e)}
    return results
