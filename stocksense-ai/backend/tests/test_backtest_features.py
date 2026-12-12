"""Walk-forward must build the same feature vector the serving pipeline builds."""
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from app.services import backtest_service, feature_service
from app.services.feature_service import DIRECTION_FEATURES

INDICATORS = [f for f in DIRECTION_FEATURES if f != "anomaly_score"]


def _df(rows: int = 400) -> pd.DataFrame:
    rng = np.random.default_rng(7)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0004, 0.02, rows)))
    idx = pd.date_range("2023-01-02", periods=rows, freq="B")
    df = pd.DataFrame({"Open": close, "High": close, "Low": close,
                       "Close": close, "Volume": 1_000_000}, index=idx)
    for i, name in enumerate(INDICATORS, start=1):
        df[name] = rng.normal(0, 1, rows) + i
    return df


def _with_anomaly(df, ticker):
    out = df.copy()
    out["anomaly_score"] = np.linspace(-1.0, 1.0, len(out))
    return out


class _Booster:
    def __init__(self, n: int):
        self._n = n

    def num_features(self) -> int:
        return self._n


class _FakeModel:
    """Stands in for XGBClassifier; records the width it was asked to score."""

    expected = 18
    seen: list[int] = []

    def load_model(self, path):
        return self

    def get_booster(self):
        return _Booster(self.expected)

    def predict_proba(self, values):
        _FakeModel.seen.append(values.shape[1])
        p = 0.6
        return np.column_stack([np.full(len(values), 1 - p), np.full(len(values), p)])


@pytest.fixture
def wired(tmp_path, monkeypatch):
    _FakeModel.seen = []
    monkeypatch.setattr(backtest_service, "_model_path", lambda t: str(tmp_path / "xgb_NVDA.json"))
    (tmp_path / "xgb_NVDA.json").write_text("{}")
    monkeypatch.setattr(backtest_service.xgb, "XGBClassifier", _FakeModel)
    return tmp_path


def test_backtest_runs_stage_one_like_serving(wired, monkeypatch):
    """The artefact wants anomaly_score, so the backtest must compute it, not drop it."""
    monkeypatch.setattr(backtest_service, "predict_anomalies", _with_anomaly)
    result = backtest_service.run_backtest(_df(), "NVDA")

    assert _FakeModel.seen == [18]
    assert result["metrics"]["n_trades"] > 0


def test_run_backtest_reports_which_artefact_it_scored(wired, monkeypatch):
    """A metric without the model identity behind it is indistinguishable from a demo number."""
    import hashlib
    import json

    artefact = wired / "xgb_NVDA.json"
    artefact.write_text(json.dumps(
        {"learner": {"learner_model_param": {"num_feature": "18"}}}))
    monkeypatch.setattr(backtest_service, "predict_anomalies", _with_anomaly)

    result = backtest_service.run_backtest(_df(), "NVDA")

    prov = result["provenance"]
    assert prov["model_sha256"] == hashlib.sha256(artefact.read_bytes()).hexdigest()
    assert prov["model_n_features"] == 18
    assert prov["model_source"] == "unknown"


def test_missing_feature_is_named_not_deferred_to_xgboost(wired, monkeypatch):
    """A stage that silently loses a column must say which one, not raise a shape error."""
    monkeypatch.setattr(backtest_service, "predict_anomalies", lambda df, t: df)

    with pytest.raises(ValueError, match="anomaly_score"):
        backtest_service.run_backtest(_df(), "NVDA")


def test_extra_feature_also_refused(wired, monkeypatch):
    def fake_predict_anomalies(df, ticker):
        out = df.copy()
        out["anomaly_score"] = 0.0
        out["unexpected_column"] = 1.0
        return out

    monkeypatch.setattr(backtest_service, "predict_anomalies", fake_predict_anomalies)
    monkeypatch.setattr(
        feature_service, "DIRECTION_FEATURES",
        [*INDICATORS, "anomaly_score", "unexpected_column"],
    )

    with pytest.raises(ValueError, match="expects 18"):
        backtest_service.run_backtest(_df(), "NVDA")
