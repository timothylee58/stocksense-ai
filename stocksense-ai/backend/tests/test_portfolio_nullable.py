"""Primary-store nullable P&L contracts using the real ClickHouse column codec."""
from pathlib import Path
import re
from types import SimpleNamespace

import pandas as pd
from clickhouse_connect.datatypes.registry import get_from_name
from clickhouse_connect.driver.ctypes import RespBuffCls as ResponseBuffer
from clickhouse_connect.driver.insert import InsertContext
from clickhouse_connect.driver.query import QueryContext

from app.schemas.risk import KillSwitchState, PortfolioSnapshot
from app.services import portfolio_history


def test_unknown_day_pnl_round_trips_primary_column_codec(monkeypatch, tmp_path):
    migration = (Path(__file__).resolve().parents[1] / "scripts" / "migrate_portfolio_nullable.sql").read_text()
    type_name = re.search(r"\bday_pnl\s+([^;]+);", migration).group(1).strip()
    column_type = get_from_name(type_name)
    stored = []

    class PrimaryStore:
        def insert_df(self, table, frame):
            assert table == "portfolio_snapshots"
            wire = bytearray()
            context = InsertContext(table, ["day_pnl"], [column_type])
            column_type.write_column(frame["day_pnl"].tolist(), wire, context)
            source = ResponseBuffer(SimpleNamespace(gen=iter([bytes(wire)]), close=lambda: None))
            decoded = column_type.read_column(source, 1, QueryContext(use_none=True))
            stored.append({**frame.iloc[0].to_dict(), "day_pnl": decoded[0]})

        def query(self, query, parameters=None):
            return SimpleNamespace(row_count=len(stored), df=lambda: pd.DataFrame(stored))

    monkeypatch.setattr(portfolio_history, "get_ch_client", lambda: PrimaryStore())
    monkeypatch.setattr(portfolio_history, "get_settings", lambda: SimpleNamespace(
        portfolio_history_jsonl=str(tmp_path / "history.jsonl"), read_only_mode=False,
    ))
    result = portfolio_history.record_snapshot(
        {"source": "moomoo-paper"},
        PortfolioSnapshot(account_id="fixture-paper", equity=100_000.0, cash=100_000.0,
                          day_pnl=None, peak_equity=None),
        KillSwitchState(enabled=False),
    )
    assert result == "clickhouse"
    rows = portfolio_history.list_snapshots()
    assert rows[0]["day_pnl"] is None
    assert rows[0]["equity"] == 100_000.0
    assert not (tmp_path / "history.jsonl").exists()


def test_primary_mixed_null_pnl_remains_json_serializable(monkeypatch):
    import json
    frame = pd.DataFrame([
        {"snapshot_id": "new", "day_pnl": None, "equity": 100_000.0},
        {"snapshot_id": "old", "day_pnl": 12.5, "equity": 100_000.0},
    ])
    client = SimpleNamespace(query=lambda *args, **kwargs: SimpleNamespace(
        row_count=2, df=lambda: frame,
    ))
    monkeypatch.setattr(portfolio_history, "get_ch_client", lambda: client)
    rows = portfolio_history.list_snapshots()
    assert rows[1]["day_pnl"] is None
    assert rows[0]["day_pnl"] == 12.5
    json.dumps(rows, allow_nan=False)
