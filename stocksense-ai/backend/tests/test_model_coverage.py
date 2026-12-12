"""Trained-serving coverage contracts, with no network or artifact deserialization."""
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import numpy as np
import pandas as pd
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


FORECAST = ["NVDA", "AAPL", "MSFT", "AMD", "GOOGL", "META", "AMZN", "TSLA"]


def forecast_bundle(directory, ticker):
    for suffix in ("lstm.pt", "lstm_scaler.pkl", "xgb.pkl"):
        (directory / f"{ticker}_{suffix}").write_bytes(b"inventory only; never deserialize")


@pytest.fixture
def serving(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    from app.api.routes import briefing, explain, predict
    from app.ml import predictor

    monkeypatch.setattr(predictor.settings, "models_dir", str(tmp_path))
    monkeypatch.setattr(explain.settings, "models_dir", str(tmp_path))
    monkeypatch.setattr(explain.settings, "demo_mode", False)

    # None of these may execute for unsupported or incomplete trained coverage.
    blocked = []
    for module, names in ((predictor, ("cache_get", "cache_set", "fetch_stock_data")),
                          (briefing, ("cache_get", "cache_set")),
                          (explain, ("cache_get", "cache_set", "_run_shap"))):
        for name in names:
            spy = AsyncMock(side_effect=AssertionError(f"unexpected {module.__name__}.{name}"))
            monkeypatch.setattr(module, name, spy)
            blocked.append(spy)
    for name in ("predict_lstm", "predict_xgb"):
        spy = Mock(side_effect=AssertionError(f"unexpected {name}"))
        monkeypatch.setattr(predictor, name, spy)
        blocked.append(spy)

    app = FastAPI()
    app.include_router(predict.router, prefix="/api")
    app.include_router(briefing.router, prefix="/api")
    app.include_router(explain.router, prefix="/api")
    with TestClient(app) as client:
        yield client, tmp_path, predictor, explain, blocked


def assert_error(response, status, code, pipeline, ticker):
    assert response.status_code == status, response.text
    detail = response.json()["detail"]
    assert set(detail) == {"code", "pipeline", "ticker", "message"}
    assert detail["code"] == code
    assert detail["pipeline"] == pipeline
    assert detail["ticker"] == ticker
    assert detail["message"]


@pytest.mark.parametrize("ticker", ["WMT", "MAYBANK.KL", "PBBANK.KL", "MY.MAYBANK", "SG.D05"])
def test_unsupported_forecast_never_touches_cache_fetch_or_models(serving, ticker):
    client, _, _, _, blocked = serving
    assert_error(client.get(f"/api/predict/{ticker}"), 404,
                 "UNSUPPORTED_MODEL_COVERAGE", "forecast", ticker)
    assert all(spy.call_count == 0 for spy in blocked)


def test_file_presence_does_not_promote_an_unsupported_ticker(serving):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "WMT")
    (directory / "xgb_WMT.json").write_bytes(b"not a supported model")
    assert_error(client.get("/api/predict/WMT"), 404,
                 "UNSUPPORTED_MODEL_COVERAGE", "forecast", "WMT")
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("missing", ["lstm.pt", "lstm_scaler.pkl", "xgb.pkl"])
def test_supported_forecast_missing_any_component_is_503_before_cache(serving, missing):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "AAPL")
    (directory / f"AAPL_{missing}").unlink()
    assert_error(client.get("/api/predict/AAPL"), 503,
                 "MODEL_BUNDLE_UNAVAILABLE", "forecast", "AAPL")
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("invalid", ["empty", "symlink"])
def test_supported_invalid_scaler_is_unavailable(serving, invalid):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "AAPL")
    scaler = directory / "AAPL_lstm_scaler.pkl"
    if invalid == "empty":
        scaler.write_bytes(b"")
    else:
        scaler.unlink()
        scaler.symlink_to(directory / "AAPL_xgb.pkl")
    assert_error(client.get("/api/predict/AAPL"), 503,
                 "MODEL_BUNDLE_UNAVAILABLE", "forecast", "AAPL")
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("ticker", ["aapl", "US.AAPL"])
def test_complete_forecast_does_not_require_direction_model(serving, ticker):
    client, directory, predictor, _, _ = serving
    forecast_bundle(directory, "AAPL")
    cached = {"ticker": "AAPL", "confidence": 0.8, "signal": "BUY"}
    predictor.cache_get.side_effect = None
    predictor.cache_get.return_value = cached
    response = client.get(f"/api/predict/{ticker}")
    assert response.status_code == 200, response.text
    assert response.json() == cached
    predictor.cache_get.assert_awaited_once_with("prediction:AAPL")
    predictor.fetch_stock_data.assert_not_called()
    predictor.predict_lstm.assert_not_called()
    predictor.predict_xgb.assert_not_called()


def test_unsupported_direction_is_explicit_even_with_forecast_or_stray_json(serving):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "AAPL")
    (directory / "xgb_AAPL.json").write_bytes(b"not declared direction coverage")
    assert_error(client.get("/api/explain/AAPL"), 404,
                 "UNSUPPORTED_MODEL_COVERAGE", "direction", "AAPL")
    assert all(spy.call_count == 0 for spy in blocked)


def test_supported_direction_missing_json_is_503_before_cache_or_fetch(serving):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "NVDA")
    assert_error(client.get("/api/explain/NVDA"), 503,
                 "MODEL_BUNDLE_UNAVAILABLE", "direction", "NVDA")
    assert all(spy.call_count == 0 for spy in blocked)


def test_complete_direction_does_not_require_forecast_bundle(serving):
    client, directory, _, explain, _ = serving
    (directory / "xgb_NVDA.json").write_bytes(b"inventory fixture")
    cached = {"ticker": "NVDA", "prediction": "UP", "probability": 0.7,
              "expected_value": 0.5, "top_features": [{"feature": "rsi", "contribution": 0.1}]}
    explain.cache_get.side_effect = None
    explain.cache_get.return_value = cached
    response = client.get("/api/explain/us.nvda")
    assert response.status_code == 200, response.text
    assert response.json() == cached
    explain.cache_get.assert_awaited_once_with("explain:NVDA")
    explain._run_shap.assert_not_called()


def test_batch_preserves_partial_success_with_machine_readable_coverage_errors(serving):
    client, directory, predictor, _, _ = serving
    forecast_bundle(directory, "AAPL")
    predictor.cache_get.side_effect = None
    predictor.cache_get.return_value = {"ticker": "AAPL", "confidence": 0.8}
    response = client.get("/api/predict/batch/aapl,WMT,NVDA")
    assert response.status_code == 200
    payload = response.json()
    assert payload["AAPL"] == {"ticker": "AAPL", "confidence": 0.8}
    for ticker, status, code in (("WMT", 404, "UNSUPPORTED_MODEL_COVERAGE"),
                                 ("NVDA", 503, "MODEL_BUNDLE_UNAVAILABLE")):
        assert payload[ticker]["status_code"] == status
        assert payload[ticker]["error"]["code"] == code
        assert payload[ticker]["error"]["pipeline"] == "forecast"
    predictor.cache_get.assert_awaited_once_with("prediction:AAPL")
    predictor.fetch_stock_data.assert_not_called()
    predictor.predict_lstm.assert_not_called()
    predictor.predict_xgb.assert_not_called()


def test_coverage_metadata_reports_declared_support_not_inferred_files(serving):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "AAPL")
    forecast_bundle(directory, "WMT")
    (directory / "xgb_NVDA.json").write_bytes(b"inventory fixture")
    (directory / "xgb_AAPL.json").write_bytes(b"not declared direction coverage")
    response = client.get("/api/predict/coverage")
    assert response.status_code == 200, response.text
    # Exact public allowlist excludes paths, weights, raw vectors and feature schemas.
    assert response.json() == {
        "schema_version": 1,
        "availability_check": "files-only",
        "pipelines": {
            "forecast": {"supported_tickers": FORECAST, "available_tickers": ["AAPL"]},
            "direction": {"supported_tickers": ["NVDA"], "available_tickers": ["NVDA"]},
        },
    }
    assert all(spy.call_count == 0 for spy in blocked)


def test_coverage_stays_declared_when_all_models_are_missing(serving):
    client, _, _, _, blocked = serving
    response = client.get("/api/predict/coverage")
    assert response.status_code == 200, response.text
    assert response.json()["pipelines"] == {
        "forecast": {"supported_tickers": FORECAST, "available_tickers": []},
        "direction": {"supported_tickers": ["NVDA"], "available_tickers": []},
    }
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.asyncio
@pytest.mark.parametrize("ticker,status,code", [
    ("WMT", 404, "UNSUPPORTED_MODEL_COVERAGE"),
    ("US.US.AAPL", 404, "UNSUPPORTED_MODEL_COVERAGE"),
    ("AAPL", 503, "MODEL_BUNDLE_UNAVAILABLE"),
])
async def test_direct_prediction_guards_even_a_warm_cache(serving, ticker, status, code):
    from app.core.model_coverage import ModelCoverageError

    _, directory, predictor, _, blocked = serving
    if ticker != "AAPL":
        forecast_bundle(directory, "AAPL")
        forecast_bundle(directory, "WMT")
    predictor.cache_get.side_effect = None
    predictor.cache_get.return_value = {"ticker": ticker, "confidence": 0.8}
    with pytest.raises(ModelCoverageError) as caught:
        await predictor.run_prediction(ticker)
    assert caught.value.status_code == status
    assert caught.value.detail["code"] == code
    assert caught.value.detail["ticker"] == ticker
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("ticker,status,code", [
    ("WMT", 404, "UNSUPPORTED_MODEL_COVERAGE"),
    ("US.US.AAPL", 404, "UNSUPPORTED_MODEL_COVERAGE"),
    ("AAPL", 503, "MODEL_BUNDLE_UNAVAILABLE"),
])
def test_briefing_guards_even_a_warm_cache(serving, ticker, status, code):
    from app.api.routes import briefing

    client, directory, _, _, blocked = serving
    if ticker != "AAPL":
        forecast_bundle(directory, "AAPL")
        forecast_bundle(directory, "WMT")
    briefing.cache_get.side_effect = None
    briefing.cache_get.return_value = {"ticker": ticker, "summary": "stale briefing"}
    assert_error(client.get(f"/api/briefing/{ticker}"), status, code, "forecast", ticker)
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("unsupported", [True, False])
def test_briefing_preserves_coverage_errors_from_prediction(serving, monkeypatch, unsupported):
    from app.api.routes import briefing
    from app.core.model_coverage import ModelCoverageError

    client, directory, _, _, _ = serving
    forecast_bundle(directory, "AAPL")
    briefing.cache_get.side_effect = None
    briefing.cache_get.return_value = None
    error = ModelCoverageError("forecast", "AAPL", unsupported=unsupported)
    monkeypatch.setattr(briefing, "run_prediction", AsyncMock(side_effect=error))
    assert_error(client.get("/api/briefing/AAPL"), error.status_code,
                 error.detail["code"], "forecast", "AAPL")
    briefing.cache_set.assert_not_called()


def test_briefing_cache_uses_canonical_ticker(serving):
    from app.api.routes import briefing

    client, directory, _, _, _ = serving
    forecast_bundle(directory, "AAPL")
    briefing.cache_get.side_effect = None
    briefing.cache_get.return_value = {"ticker": "AAPL", "summary": "cached"}
    response = client.get("/api/briefing/us.aapl")
    assert response.status_code == 200
    assert response.json()["ticker"] == "AAPL"
    briefing.cache_get.assert_awaited_once_with("briefing:AAPL")


@pytest.mark.parametrize("entry", ["single", "batch"])
def test_repeated_prefix_stays_rejected_in_single_and_batch(serving, entry):
    client, directory, _, _, blocked = serving
    forecast_bundle(directory, "AAPL")
    if entry == "single":
        assert_error(client.get("/api/predict/US.US.AAPL"), 404,
                     "UNSUPPORTED_MODEL_COVERAGE", "forecast", "US.US.AAPL")
    else:
        response = client.get("/api/predict/batch/US.US.AAPL")
        assert response.status_code == 200
        item = response.json()["US.US.AAPL"]
        assert item["status_code"] == 404
        assert item["error"]["code"] == "UNSUPPORTED_MODEL_COVERAGE"
        assert item["error"]["ticker"] == "US.US.AAPL"
    assert all(spy.call_count == 0 for spy in blocked)


@pytest.mark.parametrize("ticker,canonical", [
    (" us.aapl ", "AAPL"), ("AAPL", "AAPL"),
    ("US.US.AAPL", "US.US.AAPL"), ("US.US.US.AAPL", "US.US.US.AAPL"),
])
def test_normalization_cannot_peel_repeated_prefixes(ticker, canonical):
    from app.core.model_coverage import normalize_ticker

    assert normalize_ticker(ticker) == canonical
    assert normalize_ticker(normalize_ticker(ticker)) == canonical


def model_frame(n=90):
    close = np.linspace(100.0, 120.0, n)
    return pd.DataFrame({
        "Close": close, "Volume": np.full(n, 1000.0),
        "rsi": np.full(n, 55.0), "macd": np.full(n, 0.5),
        "macd_signal": np.full(n, 0.4), "macd_hist": np.full(n, 0.1),
        "sma_20": close * 0.99, "sma_50": close * 0.98,
        "bb_lower": close * 0.97, "bb_mid": close, "bb_upper": close * 1.03,
    }, index=pd.date_range("2026-01-01", periods=n, freq="B"))


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["direct", "single", "batch"])
async def test_prediction_uses_canonical_ticker_end_to_end(serving, entry):
    client, directory, predictor, _, _ = serving
    forecast_bundle(directory, "AAPL")
    predictor.cache_get.side_effect = None
    predictor.cache_get.return_value = None
    predictor.cache_set.side_effect = None
    predictor.fetch_stock_data.side_effect = None
    predictor.fetch_stock_data.return_value = model_frame()
    predictor.predict_lstm.side_effect = None
    predictor.predict_lstm.return_value = ([125.0] * 30, 0.8)
    predictor.predict_xgb.side_effect = None
    predictor.predict_xgb.return_value = ("BUY", 0.8)
    if entry == "direct":
        payload = await predictor.run_prediction(" us.aapl ")
    else:
        url = "/api/predict/us.aapl" if entry == "single" else "/api/predict/batch/us.aapl"
        response = client.get(url)
        assert response.status_code == 200, response.text
        payload = response.json()
        if entry == "batch":
            assert set(payload) == {"AAPL"}
            payload = payload["AAPL"]
    assert payload["ticker"] == "AAPL"
    predictor.cache_get.assert_awaited_once_with("prediction:AAPL")
    predictor.fetch_stock_data.assert_awaited_once_with("AAPL")
    assert predictor.cache_set.call_args.args[0] == "prediction:AAPL"
    assert predictor.predict_lstm.call_args.args[1] == "AAPL"
    assert predictor.predict_xgb.call_args.args[1] == "AAPL"


@pytest.fixture
def low_level(monkeypatch, tmp_path):
    import joblib
    from app.ml.models import lstm, xgb_model

    monkeypatch.setattr(lstm.settings, "models_dir", str(tmp_path))
    monkeypatch.setattr(xgb_model.settings, "models_dir", str(tmp_path))
    torch_load = Mock(side_effect=AssertionError("unexpected torch.load"))
    joblib_load = Mock(side_effect=AssertionError("unexpected joblib.load"))
    monkeypatch.setattr(lstm.torch, "load", torch_load)
    monkeypatch.setattr(joblib, "load", joblib_load)
    return tmp_path, lstm, xgb_model, torch_load, joblib_load


@pytest.mark.parametrize("model", ["lstm", "xgb"])
@pytest.mark.parametrize("ticker", ["WMT", "US.US.AAPL"])
def test_low_level_unsupported_coverage_never_loads_models(low_level, model, ticker):
    from app.core.model_coverage import ModelCoverageError

    directory, lstm, xgb, torch_load, joblib_load = low_level
    forecast_bundle(directory, "WMT")
    forecast_bundle(directory, "AAPL")
    predict = lstm.predict_lstm if model == "lstm" else xgb.predict_xgb
    with pytest.raises(ModelCoverageError) as caught:
        predict(model_frame(), ticker)
    assert caught.value.status_code == 404
    assert caught.value.detail["ticker"] == ticker
    torch_load.assert_not_called()
    joblib_load.assert_not_called()


@pytest.mark.parametrize("model", ["lstm", "xgb"])
@pytest.mark.parametrize("component", ["lstm.pt", "lstm_scaler.pkl", "xgb.pkl"])
@pytest.mark.parametrize("invalid", ["missing", "empty", "symlink"])
def test_low_level_requires_the_entire_forecast_bundle(low_level, model, component, invalid):
    from app.core.model_coverage import ModelCoverageError

    directory, lstm, xgb, torch_load, joblib_load = low_level
    forecast_bundle(directory, "AAPL")
    path = directory / f"AAPL_{component}"
    path.unlink()
    if invalid == "empty":
        path.touch()
    elif invalid == "symlink":
        target = directory / "inventory-target"
        target.write_bytes(b"inventory only")
        path.symlink_to(target)
    predict = lstm.predict_lstm if model == "lstm" else xgb.predict_xgb
    with pytest.raises(ModelCoverageError) as caught:
        predict(model_frame(), "AAPL")
    assert caught.value.status_code == 503
    assert caught.value.detail["ticker"] == "AAPL"
    torch_load.assert_not_called()
    joblib_load.assert_not_called()


@pytest.fixture
def in_memory_models(low_level):
    directory, lstm, xgb, torch_load, joblib_load = low_level
    forecast_bundle(directory, "AAPL")
    # In-memory fixtures only: no saved weights, pickle reads, or training.
    net = lstm._LSTMNet(len(lstm.FEATURE_COLS), lstm.settings.lstm_hidden, lstm.settings.lstm_layers)
    torch_load.side_effect = None
    torch_load.return_value = {
        "cols": lstm.FEATURE_COLS, "n_features": len(lstm.FEATURE_COLS), "state": net.state_dict(),
    }
    scaler = SimpleNamespace(transform=lambda data: data, inverse_transform=lambda data: data)
    classifier = Mock()
    classifier.predict_proba.return_value = np.array([[0.2, 0.7, 0.1]])
    encoder = Mock()
    encoder.inverse_transform.return_value = np.array(["BUY"])

    def load(path):
        if path.name == "AAPL_lstm_scaler.pkl":
            return scaler
        assert path.name == "AAPL_xgb.pkl"
        return {"model": classifier, "label_encoder": encoder}

    joblib_load.side_effect = load
    return low_level


@pytest.mark.parametrize("model", ["lstm", "xgb"])
def test_low_level_uses_canonical_model_paths(in_memory_models, model):
    directory, lstm, xgb, torch_load, joblib_load = in_memory_models
    if model == "lstm":
        prices, confidence = lstm.predict_lstm(model_frame(), " us.aapl ")
        assert len(prices) == 30
        assert np.isfinite(prices).all()
        assert torch_load.call_args.args[0] == directory / "AAPL_lstm.pt"
        assert joblib_load.call_args.args[0] == directory / "AAPL_lstm_scaler.pkl"
    else:
        signal, confidence = xgb.predict_xgb(model_frame(), " us.aapl ")
        assert signal == "BUY"
        assert confidence == 0.7
        assert joblib_load.call_args.args[0] == directory / "AAPL_xgb.pkl"
    assert 0 <= confidence <= 1


def assert_safe_input_error(error):
    assert error.status_code == 503
    assert set(error.detail) == {"code", "pipeline", "ticker", "message"}
    assert error.detail["code"] == "MODEL_INPUT_UNAVAILABLE"
    assert error.detail["pipeline"] == "forecast"
    assert error.detail["ticker"] == "AAPL"
    assert str(error) == error.detail["message"]
    for private in ("/", "macd", "secret-value"):
        assert private not in str(error)


@pytest.mark.parametrize("invalid", ["missing_feature", "short", "empty", "all_null", "infinite", "nonnumeric"])
def test_lstm_unusable_inputs_never_return_a_momentum_forecast(in_memory_models, invalid):
    _, lstm, _, _, _ = in_memory_models
    frame = model_frame()
    if invalid == "missing_feature":
        frame = frame.drop(columns="macd")
    elif invalid == "short":
        frame = frame.iloc[:lstm.settings.seq_len - 1]
    elif invalid == "empty":
        frame = frame.iloc[:0]
    else:
        frame["macd"] = {"all_null": np.nan, "infinite": np.inf, "nonnumeric": "secret-value"}[invalid]
    with pytest.raises(ValueError) as caught:
        lstm.predict_lstm(frame, "AAPL")
    assert_safe_input_error(caught.value)


@pytest.mark.parametrize("invalid", ["all_null", "empty", "single_row", "missing_close", "missing_volume", "infinite", "nonnumeric"])
def test_xgb_unusable_inputs_never_return_a_rule_based_signal(in_memory_models, invalid):
    _, _, xgb, _, _ = in_memory_models
    frame = model_frame()
    if invalid == "all_null":
        frame.loc[:, :] = np.nan
    elif invalid == "empty":
        frame = frame.iloc[:0]
    elif invalid == "single_row":
        frame = frame.iloc[:1]
    elif invalid.startswith("missing_"):
        frame = frame.drop(columns="Close" if invalid == "missing_close" else "Volume")
    else:
        frame["macd"] = np.inf if invalid == "infinite" else "secret-value"
    with pytest.raises(ValueError) as caught:
        xgb.predict_xgb(frame, "AAPL")
    assert_safe_input_error(caught.value)


@pytest.mark.parametrize("entry", ["single", "batch", "briefing"])
def test_unusable_prediction_inputs_return_safe_structured_errors(serving, entry):
    from app.api.routes import briefing

    client, directory, predictor, _, _ = serving
    forecast_bundle(directory, "AAPL")
    predictor.cache_get.side_effect = None
    predictor.cache_get.return_value = None
    predictor.fetch_stock_data.side_effect = None
    predictor.fetch_stock_data.return_value = pd.DataFrame()
    briefing.cache_get.side_effect = None
    briefing.cache_get.return_value = None
    url = {"single": "/api/predict/AAPL", "batch": "/api/predict/batch/AAPL",
           "briefing": "/api/briefing/AAPL"}[entry]
    response = client.get(url)
    if entry == "batch":
        item = response.json()["AAPL"]
        assert item["status_code"] == 503
        assert item["error"]["code"] == "MODEL_INPUT_UNAVAILABLE"
    else:
        assert_error(response, 503, "MODEL_INPUT_UNAVAILABLE", "forecast", "AAPL")
    predictor.cache_set.assert_not_called()
    predictor.predict_lstm.assert_not_called()
    predictor.predict_xgb.assert_not_called()
    briefing.cache_set.assert_not_called()
