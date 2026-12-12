import math
from datetime import datetime

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.api.routes import websocket


@pytest.mark.parametrize("price", [123.45, 0.0, float("nan"), float("inf")])
def test_socket_reports_daily_close_provenance_or_unavailable(monkeypatch, price):
    async def latest(ticker):
        assert ticker == "AAPL"
        return price

    async def stop_after_message(seconds):
        raise WebSocketDisconnect()

    monkeypatch.setattr(websocket, "get_latest_price", latest)
    monkeypatch.setattr(websocket.asyncio, "sleep", stop_after_message)
    app = FastAPI()
    app.include_router(websocket.router, prefix="/api")
    with TestClient(app).websocket_connect("/api/ws/ticker/AAPL") as connection:
        payload = connection.receive_json()
    assert payload["ticker"] == "AAPL"
    assert payload["source"] == "yfinance"
    assert payload["frequency"] == "daily"
    assert datetime.fromisoformat(payload["ts"]).tzinfo is not None
    if price > 0 and math.isfinite(price):
        assert payload["price"] == 123.45
        assert payload["status"] == "delayed"
    else:
        assert payload["price"] is None
        assert payload["status"] == "unavailable"
