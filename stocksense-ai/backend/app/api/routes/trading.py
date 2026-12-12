"""Paper trading endpoints: authorization and the shared execution boundary."""
from __future__ import annotations

import asyncio
import hmac
import logging

from fastapi import APIRouter, Header, HTTPException, Query

from app.core.config import get_settings
from app.data.moomoo_trade_client import PaperTradeError
from app.schemas.risk import KillSwitchRequest, OrderIntent, PortfolioSnapshot
from app.services import decision_ledger, paper_broker
from app.services.paper_execution import PaperExecutionError, submit_paper
from app.services.risk_gate import RiskStateUnavailable, get_kill_switch, set_kill_switch

logger = logging.getLogger(__name__)
router = APIRouter()
settings = get_settings()


def _require_admin(x_admin_token: str = Header(default="", alias="X-Admin-Token")) -> str:
    expected = settings.admin_api_token
    if not expected or not hmac.compare_digest(x_admin_token, expected):
        raise HTTPException(status_code=401, detail="Invalid admin token")
    return "admin"


@router.get("/trading/account")
async def trading_account():
    """Paper account snapshot + guard status. Never returns live account data."""
    try:
        status, portfolio, kill = await asyncio.gather(
            asyncio.to_thread(paper_broker.account_status),
            asyncio.to_thread(paper_broker.get_portfolio),
            get_kill_switch(),
        )
    except PaperTradeError as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})
    except RiskStateUnavailable:
        raise HTTPException(status_code=503, detail={"code": "RISK_STATE_UNAVAILABLE"})
    except Exception as exc:
        logger.warning("Account snapshot failed: %s", exc)
        raise HTTPException(status_code=503, detail={"code": "ACCOUNT_UNAVAILABLE"})
    return {"account": status, "portfolio": portfolio.model_dump(mode="json"),
            "kill_switch": kill.model_dump(mode="json")}


@router.get("/trading/positions")
async def trading_positions():
    try:
        portfolio: PortfolioSnapshot = await asyncio.to_thread(paper_broker.get_portfolio)
    except PaperTradeError as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})
    return portfolio.model_dump(mode="json")


@router.get("/trading/decisions")
async def trading_decisions(
    limit: int = Query(default=50, ge=1, le=500),
    ticker: str | None = Query(default=None),
):
    records = await asyncio.to_thread(decision_ledger.list_decisions, limit, ticker)
    return {"count": len(records), "decisions": records}


@router.post("/trading/orders")
async def submit_order(
    intent: OrderIntent,
    x_agent_id: str = Header(default="agent", alias="X-Agent-Id"),
    x_admin_token: str = Header(default="", alias="X-Admin-Token"),
):
    if get_settings().read_only_mode:
        raise HTTPException(status_code=403, detail={
            "code": "READ_ONLY_MODE", "message": "trading runs only on the local paper stack"})
    _require_admin(x_admin_token)
    try:
        return await submit_paper(intent, actor=x_agent_id.strip() or "agent")
    except PaperExecutionError as exc:
        status = 422 if exc.code == "IDEMPOTENCY_KEY_REQUIRED" else (
            409 if exc.code in {"EXECUTION_BUSY", "IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_UNRESOLVED"} else 503)
        raise HTTPException(status_code=status, detail={"code": exc.code})
    except PaperTradeError as exc:
        raise HTTPException(status_code=503, detail={"code": exc.code, "message": exc.message})
    except Exception as exc:
        logger.warning("Paper submission unavailable: %s", exc)
        raise HTTPException(status_code=503, detail={"code": "PAPER_EXECUTION_UNAVAILABLE"})


@router.get("/risk/kill-switch")
async def read_kill_switch():
    try:
        return (await get_kill_switch()).model_dump(mode="json")
    except RiskStateUnavailable:
        raise HTTPException(status_code=503, detail={"code": "RISK_STATE_UNAVAILABLE"})


@router.post("/risk/kill-switch")
async def write_kill_switch(
    body: KillSwitchRequest,
    x_admin_token: str = Header(default="", alias="X-Admin-Token"),
    x_agent_id: str = Header(default="admin", alias="X-Agent-Id"),
):
    _require_admin(x_admin_token)
    if get_settings().read_only_mode:
        raise HTTPException(status_code=403, detail={
            "code": "READ_ONLY_MODE", "message": "kill switch is operator-only on the local stack"})
    try:
        state = await set_kill_switch(body.enabled, body.reason, x_agent_id)
    except RiskStateUnavailable:
        raise HTTPException(status_code=503, detail={"code": "RISK_STATE_UNAVAILABLE"})
    logger.warning("Kill switch set to %s by %s: %s", body.enabled, x_agent_id, body.reason)
    return state.model_dump(mode="json")
