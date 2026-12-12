"""A stored backtest row must say which model bytes produced it, and where they came from."""
from __future__ import annotations

from app.core import ch_store


class RecordingClient:
    def __init__(self):
        self.tables = []

    def insert_df(self, table, frame):
        self.tables.append((table, frame))


def _capture(monkeypatch, result):
    client = RecordingClient()
    monkeypatch.setattr(ch_store, "get_ch_client", lambda: client)
    monkeypatch.setattr(ch_store, "get_settings", lambda: type("S", (), {"read_only_mode": False})())
    ch_store.ch_write_backtest("NVDA", result)
    assert len(client.tables) == 1
    return client.tables[0][1].iloc[0]


def test_provenance_from_the_run_lands_in_the_row(monkeypatch):
    row = _capture(monkeypatch, {
        "metrics": {"sharpe_ratio": -4.472},
        "test_period": {"start": "2026-06-26", "end": "2026-11-20"},
        "provenance": {
            "model_sha256": "ab" * 32,
            "model_n_features": 18,
            "model_source": "synthetic-demo",
        },
    })
    assert row["model_sha256"] == "ab" * 32
    assert row["model_n_features"] == 18
    assert row["model_source"] == "synthetic-demo"


def test_missing_provenance_is_recorded_as_unknown_not_blanked(monkeypatch):
    """A caller that never computed provenance must not be stored as if it were trustworthy."""
    row = _capture(monkeypatch, {
        "metrics": {"sharpe_ratio": 0.5},
        "test_period": {"start": "2026-06-26", "end": "2026-11-20"},
    })
    assert row["model_source"] == "unknown"
    assert row["model_sha256"] == ""
    assert row["model_n_features"] == 0
