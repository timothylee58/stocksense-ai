"""Pre-trade risk gate.

Every order intent is evaluated before it reaches the paper broker.  The gate
is a pure function over (intent, portfolio, limits, kill-switch) so the same
logic can be unit-tested and replayed from the decision ledger.

Kill switch semantics: when active, new BUY orders are blocked and SELL orders
remain allowed so the book can be flattened.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timezone

from app.core.redis_client import get_redis
from app.schemas.risk import (
    KillSwitchState,
    OrderIntent,
    OrderSide,
    OrderType,
    PortfolioSnapshot,
    RiskCheck,
    RiskDecision,
    RiskLimits,
)

logger = logging.getLogger(__name__)

KILL_SWITCH_KEY = "risk:kill_switch"

KILL_SWITCH_ACTIVE = "KILL_SWITCH_ACTIVE"
MARKET_ORDER_FORBIDDEN = "MARKET_ORDER_FORBIDDEN"
QUOTE_TIMESTAMP_MISSING = "QUOTE_TIMESTAMP_MISSING"
STALE_QUOTE = "STALE_QUOTE"
UNIVERSE_NOT_TRADABLE = "UNIVERSE_NOT_TRADABLE"
ORDER_NOTIONAL_EXCEEDED = "ORDER_NOTIONAL_EXCEEDED"
POSITION_LIMIT_EXCEEDED = "POSITION_LIMIT_EXCEEDED"
GROSS_EXPOSURE_EXCEEDED = "GROSS_EXPOSURE_EXCEEDED"
INSUFFICIENT_CASH = "INSUFFICIENT_CASH"
CASH_BUFFER_BREACHED = "CASH_BUFFER_BREACHED"
DAILY_LOSS_LIMIT_BREACHED = "DAILY_LOSS_LIMIT_BREACHED"
MAX_DRAWDOWN_BREACHED = "MAX_DRAWDOWN_BREACHED"
MAX_OPEN_POSITIONS_EXCEEDED = "MAX_OPEN_POSITIONS_EXCEEDED"
POSITION_NOT_HELD = "POSITION_NOT_HELD"

RISK_STATE_UNAVAILABLE = "RISK_STATE_UNAVAILABLE"
RISK_HISTORY_UNAVAILABLE = "RISK_HISTORY_UNAVAILABLE"


class RiskStateUnavailable(RuntimeError):
    def __init__(self):
        super().__init__(RISK_STATE_UNAVAILABLE)

_NON_US_PREFIXES = ("MY.", "HK.", "SG.", "SH.", "SZ.", "CA.")
_NON_US_SUFFIXES = (".KL", ".HK", ".SI", ".SG", ".SS", ".SZ", ".BJ", ".TO", ".V")


def is_us_ticker(ticker: str) -> bool:
    t = ticker.strip().upper()
    return not (t.startswith(_NON_US_PREFIXES) or t.endswith(_NON_US_SUFFIXES))


def _check(name: str, passed: bool, code: str, detail: str) -> RiskCheck:
    return RiskCheck(name=name, passed=passed, code="" if passed else code, detail=detail)


def evaluate_order(
    decision_id: str,
    intent: OrderIntent,
    portfolio: PortfolioSnapshot,
    limits: RiskLimits,
    kill_switch: KillSwitchState | None = None,
    now: datetime | None = None,
) -> RiskDecision:
    """Evaluate one order. No I/O — deterministic and replayable."""
    ks = kill_switch or KillSwitchState()
    now = now or datetime.now(timezone.utc)
    equity = portfolio.equity
    held = portfolio.position_for(intent.ticker)
    gross_before = sum(abs(p.market_value) for p in portfolio.positions)
    notional = round(intent.quantity * intent.price, 2)
    is_buy = intent.side == OrderSide.BUY
    day_pnl_pct = portfolio.day_pnl / equity if portfolio.day_pnl is not None else None
    peak = portfolio.peak_equity
    drawdown_pct = max(0.0, (peak - equity) / peak) if peak is not None else None
    checks: list[RiskCheck] = []

    checks.append(_check(
        "kill_switch",
        not (ks.enabled and is_buy),
        KILL_SWITCH_ACTIVE,
        "kill switch active — new buys blocked, sells allowed" if ks.enabled else "inactive",
    ))

    if limits.require_limit_orders:
        checks.append(_check(
            "order_type",
            intent.order_type == OrderType.LIMIT,
            MARKET_ORDER_FORBIDDEN,
            f"order_type={intent.order_type.value}; limit orders only",
        ))

    if limits.us_only:
        in_universe = is_us_ticker(intent.ticker)
        checks.append(_check(
            "universe",
            in_universe,
            UNIVERSE_NOT_TRADABLE,
            f"{intent.ticker} is in the US-only paper universe" if in_universe
            else f"{intent.ticker} is outside the US-only paper universe",
        ))

    if is_buy and limits.max_quote_age_s is not None:
        if intent.quote_ts is None:
            checks.append(_check(
                "quote_freshness", False, QUOTE_TIMESTAMP_MISSING,
                "buys must cite quote_ts for the price they were sized on",
            ))
        else:
            age_s = (now - intent.quote_ts).total_seconds()
            checks.append(_check(
                "quote_freshness",
                -1.0 <= age_s <= limits.max_quote_age_s,
                STALE_QUOTE,
                f"quote age {age_s:.0f}s vs max {limits.max_quote_age_s:.0f}s",
            ))

    if is_buy:
        checks.append(_check(
            "order_notional",
            notional <= limits.max_order_notional,
            ORDER_NOTIONAL_EXCEEDED,
            f"{notional:.2f} vs limit {limits.max_order_notional:.2f}",
        ))

        projected_position_value = abs(held.market_value) + notional
        projected_position_pct = projected_position_value / equity
        checks.append(_check(
            "position_limit",
            projected_position_pct <= limits.max_position_pct,
            POSITION_LIMIT_EXCEEDED,
            f"{projected_position_pct:.1%} vs limit {limits.max_position_pct:.1%}",
        ))

        projected_gross = gross_before + notional
        projected_gross_pct = projected_gross / equity
        checks.append(_check(
            "gross_exposure",
            projected_gross_pct <= limits.max_gross_exposure_pct,
            GROSS_EXPOSURE_EXCEEDED,
            f"{projected_gross_pct:.1%} vs limit {limits.max_gross_exposure_pct:.1%}",
        ))

        cash_after = portfolio.cash - notional
        checks.append(_check(
            "cash_available",
            cash_after >= 0,
            INSUFFICIENT_CASH,
            f"cash {portfolio.cash:.2f}, required {notional:.2f}",
        ))
        if cash_after >= 0:
            buffer_after = cash_after / equity
            checks.append(_check(
                "cash_buffer",
                buffer_after >= limits.min_cash_buffer_pct,
                CASH_BUFFER_BREACHED,
                f"{buffer_after:.1%} vs floor {limits.min_cash_buffer_pct:.1%}",
            ))

        checks.append(_check(
            "risk_history", day_pnl_pct is not None and drawdown_pct is not None,
            RISK_HISTORY_UNAVAILABLE, "verified daily P&L and historical peak required",
        ))
        if day_pnl_pct is not None:
            checks.append(_check(
                "daily_loss", day_pnl_pct > -limits.max_daily_loss_pct,
                DAILY_LOSS_LIMIT_BREACHED,
                f"{day_pnl_pct:.2%} vs limit -{limits.max_daily_loss_pct:.2%}",
            ))
        if drawdown_pct is not None:
            checks.append(_check(
                "drawdown", drawdown_pct < limits.max_drawdown_pct,
                MAX_DRAWDOWN_BREACHED,
                f"{drawdown_pct:.1%} vs limit {limits.max_drawdown_pct:.1%}",
            ))

        open_positions = sum(1 for p in portfolio.positions if p.quantity > 0)
        adding_new_name = held.quantity <= 0
        checks.append(_check(
            "open_positions",
            not adding_new_name or open_positions < limits.max_open_positions,
            MAX_OPEN_POSITIONS_EXCEEDED,
            f"{open_positions} open vs limit {limits.max_open_positions}",
        ))
    else:
        projected_gross_pct = max(0.0, gross_before - notional) / equity
        projected_position_pct = max(0.0, abs(held.market_value) - notional) / equity
        cash_after = portfolio.cash + notional
        checks.append(_check(
            "position_held",
            intent.quantity <= held.quantity,
            POSITION_NOT_HELD,
            f"sell {intent.quantity} vs held {held.quantity} — shorting disabled",
        ))

    failed = [c for c in checks if not c.passed]
    return RiskDecision(
        decision_id=decision_id,
        approved=not failed,
        reason_codes=sorted({c.code for c in failed}),
        checks=checks,
        order=intent,
        account_id=portfolio.account_id,
        kill_switch_active=ks.enabled,
        notional=notional,
        projected_position_pct=round(projected_position_pct, 6),
        projected_gross_pct=round(projected_gross_pct, 6),
        cash_after=round(cash_after, 2),
        day_pnl_pct=round(day_pnl_pct, 6) if day_pnl_pct is not None else None,
        drawdown_pct=round(drawdown_pct, 6) if drawdown_pct is not None else None,
    )


async def get_kill_switch() -> KillSwitchState:
    try:
        raw = await get_redis().get(KILL_SWITCH_KEY)
        payload = json.loads(raw)
        if not isinstance(payload, dict) or type(payload.get("enabled")) is not bool:
            raise ValueError("missing or non-boolean enabled")
        return KillSwitchState.model_validate_json(raw, strict=True)
    except Exception as exc:
        raise RiskStateUnavailable() from exc


async def set_kill_switch(enabled: bool, reason: str, actor: str) -> KillSwitchState:
    state = KillSwitchState(
        enabled=enabled,
        reason=reason.strip(),
        actor=actor.strip(),
        updated_at=datetime.now(timezone.utc),
    )
    try:
        if not await get_redis().set(KILL_SWITCH_KEY, state.model_dump_json()):
            raise RuntimeError("write not acknowledged")
    except Exception as exc:
        raise RiskStateUnavailable() from exc
    return state
