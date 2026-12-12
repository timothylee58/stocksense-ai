"""Fail-closed paper submission regressions; no external services."""
import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.routes import agent_run, trading
from app.schemas.risk import KillSwitchState, OrderIntent, PortfolioSnapshot, RiskLimits
from app.services import risk_gate, portfolio_history


def intent(**changes):
    return OrderIntent(**dict(dict(ticker="AAPL", side="BUY", quantity=1, price=100,
        quote_ts=datetime.now(timezone.utc), dry_run=False, idempotency_key="stable"), **changes))


@pytest.mark.parametrize("module,name", [(trading, "_require_admin"), (agent_run, "_authorize")])
def test_admin_secret_fallback_and_demo_bypass_rejected(monkeypatch, module, name):
    settings = SimpleNamespace(admin_api_token="", secret_key="default-secret", demo_mode=True)
    monkeypatch.setattr(module, "get_settings", lambda: settings)
    if module is trading:
        monkeypatch.setattr(module, "settings", settings)
    for token in ("", "default-secret"):
        with pytest.raises(HTTPException) as error:
            getattr(module, name)(token)
        assert error.value.status_code == 401


def test_order_route_requires_admin_and_stable_key(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    settings = SimpleNamespace(admin_api_token="explicit", read_only_mode=False)
    monkeypatch.setattr(trading, "settings", settings)
    monkeypatch.setattr(trading, "get_settings", lambda: settings)
    def forbidden():
        raise AssertionError("unauthorized request reached broker")
    monkeypatch.setattr(trading.paper_broker, "get_portfolio", forbidden)
    app = FastAPI()
    app.include_router(trading.router)
    client = TestClient(app)
    data = intent(idempotency_key="").model_dump(mode="json")
    assert client.post("/trading/orders", json=data).status_code == 401
    assert client.post("/trading/orders", json=data,
                       headers={"X-Admin-Token": "explicit"}).status_code == 422


def test_missing_history_is_null_and_blocks_buy_not_held_sell():
    p = PortfolioSnapshot(account_id="paper", equity=100000, cash=100000)
    decision = risk_gate.evaluate_order("d", intent(), p, RiskLimits(), KillSwitchState())
    assert decision.approved is False
    assert "RISK_HISTORY_UNAVAILABLE" in decision.reason_codes
    assert decision.day_pnl_pct is None and decision.drawdown_pct is None
    sell = risk_gate.evaluate_order("s", intent(side="SELL"), p, RiskLimits(), KillSwitchState())
    assert "POSITION_NOT_HELD" in sell.reason_codes
    assert "RISK_HISTORY_UNAVAILABLE" not in sell.reason_codes


@pytest.mark.parametrize("value", [None, "bad-json", "{}", '{"enabled":"false"}'])
def test_strict_kill_read_does_not_use_default(monkeypatch, value):
    class Redis:
        async def get(self, key):
            return value
    monkeypatch.setattr(risk_gate, "get_redis", lambda: Redis())
    with pytest.raises(Exception, match="RISK_STATE_UNAVAILABLE"):
        asyncio.run(risk_gate.get_kill_switch())


@pytest.mark.parametrize("field", ["equity", "cash"])
def test_infinite_portfolio_values_rejected(field):
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        PortfolioSnapshot(**{**{"equity": 100000, "cash": 100000}, field: float("inf")})


def test_kill_write_outage_is_not_acknowledged(monkeypatch):
    class Redis:
        async def set(self, *args):
            raise ConnectionError("offline")
    monkeypatch.setattr(risk_gate, "get_redis", lambda: Redis())
    with pytest.raises(Exception, match="RISK_STATE_UNAVAILABLE"):
        asyncio.run(risk_gate.set_kill_switch(True, "stop", "test"))


def test_broker_history_does_not_hide_current_orders_or_invent_risk_history(monkeypatch):
    from app.data import moomoo_trade_client as client
    class Context:
        def order_list_query(self, **kwargs):
            assert kwargs == {"trd_env": "SIMULATE", "acc_id": 123, "refresh_cache": True}
            return 0, [{"order_id": str(i), "order_status": "SUBMITTED"} for i in range(250)]
        def history_order_list_query(self, **kwargs):
            return 0, []
        def position_list_query(self, **kwargs):
            return 0, []
    monkeypatch.setattr(client, "_sdk", lambda: SimpleNamespace(RET_OK=0, TrdEnv=SimpleNamespace(SIMULATE="SIMULATE")))
    monkeypatch.setattr(client, "_get_ctx", lambda: Context())
    monkeypatch.setattr(client, "_acc_id", lambda: 123)
    monkeypatch.setattr(client, "verify_paper_guard", lambda: {"account_id": "123", "equity": 100000, "cash": 100000, "market_value": 0})
    assert len(client.list_paper_orders(500)) == 250
    assert len(client.list_current_paper_orders()) == 250
    snapshot = client.get_paper_portfolio()
    assert snapshot.day_pnl is None and snapshot.peak_equity is None


@pytest.mark.parametrize("data", [None, "", {}, ["bad-row"]])
def test_malformed_current_orders_are_unavailable_not_empty(data):
    from app.data import moomoo_trade_client as client
    with pytest.raises(client.BrokerUnavailable):
        client._order_rows(data)


@pytest.mark.parametrize("status,expected", [("FILLED_PART", "partially_filled"), ("FAILED", "failed"), ("unexpected", "unknown")])
def test_broker_supplied_fill_details_are_preserved(monkeypatch, status, expected):
    from app.data import moomoo_trade_client as client
    class Context:
        def place_order(self, **kwargs):
            assert kwargs["trd_env"] == "SIMULATE"
            return 0, [{"order_id": "B1", "order_status": status, "dealt_qty": 0.5, "dealt_avg_price": 99.0}]
    sdk = SimpleNamespace(RET_OK=0, TrdEnv=SimpleNamespace(SIMULATE="SIMULATE"),
                          TrdSide=SimpleNamespace(BUY="BUY", SELL="SELL"),
                          OrderType=SimpleNamespace(MARKET="MARKET", NORMAL="NORMAL"))
    monkeypatch.setattr(client, "_sdk", lambda: sdk)
    monkeypatch.setattr(client, "_get_ctx", lambda: Context())
    monkeypatch.setattr(client, "_acc_id", lambda: 123)
    monkeypatch.setattr(client, "verify_paper_guard", lambda: {"trd_env": "SIMULATE"})
    result = client.place_paper_order(intent())
    assert result.status == expected
    assert result.filled_quantity == 0.5 and result.filled_price == 99.0
    assert result.filled_at is None


def test_null_history_roundtrip(monkeypatch, tmp_path):
    monkeypatch.setattr(portfolio_history, "get_settings", lambda: SimpleNamespace(
        portfolio_history_jsonl=str(tmp_path / "history.jsonl")))
    monkeypatch.setattr(portfolio_history, "get_ch_client", lambda: None)
    p = PortfolioSnapshot(account_id="paper", equity=100000, cash=100000)
    assert portfolio_history.record_snapshot({}, p, KillSwitchState()) == "jsonl"
    assert portfolio_history.list_snapshots()[0]["day_pnl"] is None
