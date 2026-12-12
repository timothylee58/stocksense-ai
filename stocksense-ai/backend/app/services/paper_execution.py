"""Durable, fail-closed paper submission shared by HTTP and agent sessions.

The host-local flock has no lease. SQLite commits MAY_HAVE_SENT before the
broker call; neither retries nor recovery ever send an existing intent again.
All blocking filesystem/SQLite work is offloaded; cancellation joins the whole
critical section, including an in-flight SDK thread, before releasing the lock.
"""
from __future__ import annotations

import asyncio
import fcntl
import hashlib
import json
import sqlite3
import uuid
from pathlib import Path

from app.core.config import get_settings
from app.data.moomoo_trade_client import order_remark
from app.schemas.risk import OrderExecution, OrderIntent, RiskCheck, RiskDecision, RiskLimits
from app.services import decision_ledger, paper_broker, risk_gate

TERMINAL = {
    "FILLED", "FILLED_ALL", "CANCELLED", "CANCELED", "CANCELLED_ALL",
    "CANCELLED_PART", "FAILED", "DISABLED", "DELETED",
}


class PaperExecutionError(RuntimeError):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


class PaperBroker:
    async def account_status(self):
        return await asyncio.to_thread(paper_broker.account_status)

    async def portfolio(self):
        return await asyncio.to_thread(paper_broker.get_portfolio)

    async def current_orders(self):
        return await asyncio.to_thread(paper_broker.current_orders)

    async def history_orders(self):
        return await asyncio.to_thread(paper_broker.list_orders)

    async def execute(self, intent):
        return await asyncio.to_thread(paper_broker.execute_order, intent)


def storage_paths() -> tuple[Path, Path]:
    ledger = Path(get_settings().decision_ledger_jsonl)
    if not ledger.is_absolute():
        ledger = Path(__file__).resolve().parents[2] / ledger
    ledger = ledger.resolve()
    return ledger.with_suffix(".paper.sqlite3"), ledger.with_suffix(".paper.lock")


def _open_store():
    db, lock_path = storage_paths()
    handle = None
    conn = None
    try:
        db.parent.mkdir(parents=True, exist_ok=True)
        handle = lock_path.open("a")
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise PaperExecutionError("EXECUTION_BUSY") from exc
        conn = sqlite3.connect(db, timeout=0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA fullfsync=ON")
        conn.execute("""CREATE TABLE IF NOT EXISTS submissions (
            account TEXT NOT NULL, env TEXT NOT NULL, key TEXT NOT NULL,
            fingerprint TEXT NOT NULL, state TEXT NOT NULL,
            resolved INTEGER NOT NULL, payload TEXT NOT NULL, actor TEXT NOT NULL,
            PRIMARY KEY(account, env, key))""")
        conn.commit()
        return conn, handle
    except Exception as exc:
        if conn is not None:
            conn.close()
        if handle is not None:
            handle.close()
        if isinstance(exc, PaperExecutionError):
            raise
        raise PaperExecutionError("STORAGE_UNAVAILABLE") from exc


def _close_store(conn, handle):
    try:
        conn.close()
    finally:
        handle.close()  # Closing the descriptor releases flock, even after errors.


def _rows(conn, account):
    return [dict(row) for row in conn.execute(
        "SELECT * FROM submissions WHERE account=? AND env='SIMULATE'", (account,))]


def _save(conn, account, key, fingerprint, state, resolved, payload, actor):
    # Only the original decision may advance its row. Never reset an existing
    # intent to PREPARED/NOT_SENT just because another caller chose the same key.
    transitions = {
        "PREPARED": {"NOT_SENT", "MAY_HAVE_SENT"},
        "NOT_SENT": {"NOT_SENT", "TERMINAL"},
        "MAY_HAVE_SENT": {"OUTCOME", "TERMINAL"},
        "OUTCOME": {"OUTCOME", "TERMINAL"},
        "TERMINAL": {"TERMINAL"},
    }
    with conn:
        row = conn.execute("SELECT * FROM submissions WHERE account=? AND env='SIMULATE' AND key=?",
                           (account, key)).fetchone()
        if row is not None:
            previous = json.loads(row["payload"])
            if (row["fingerprint"] != fingerprint or row["actor"] != actor or
                    previous["decision"] != payload["decision"] or
                    previous.get("run_id") != payload.get("run_id") or
                    state not in transitions.get(row["state"], set()) or
                    (state in {"MAY_HAVE_SENT", "OUTCOME"} and resolved)):
                raise PaperExecutionError("IDEMPOTENCY_CONFLICT")
            conn.execute("""UPDATE submissions SET state=?, resolved=?, payload=?
                WHERE account=? AND env='SIMULATE' AND key=?""",
                (state, int(resolved), json.dumps(payload, allow_nan=False), account, key))
        else:
            conn.execute("INSERT INTO submissions VALUES (?, 'SIMULATE', ?, ?, ?, ?, ?, ?)",
                (account, key, fingerprint, state, int(resolved),
                 json.dumps(payload, allow_nan=False), actor))


async def _persist(conn, account, key, fingerprint, state, resolved, payload, actor):
    try:
        await asyncio.to_thread(_save, conn, account, key, fingerprint, state, resolved, payload, actor)
    except PaperExecutionError:
        raise
    except Exception as exc:
        raise PaperExecutionError("STORAGE_UNAVAILABLE") from exc


def _fingerprint(intent):
    # Quote time and prose do not alter the executable order; price/size/type do.
    fields = intent.model_dump(mode="json", include={
        "ticker", "side", "quantity", "price", "order_type", "dry_run", "strategy_id", "model_version",
    })
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def _reject(intent, decision_id, code, account=""):
    return RiskDecision(decision_id=decision_id, approved=False, order=intent,
                        account_id=account, reason_codes=[code], checks=[
                            RiskCheck(name="paper_safety", passed=False, code=code, detail=code)])


async def _ledger(method, *args):
    try:
        return await asyncio.to_thread(method, *args)
    except Exception:
        return "unavailable"


def _status(order):
    return str(order.get("status", "")).upper().split(".")[-1]


def _orders(value):
    if not isinstance(value, list) or any(not isinstance(o, dict) for o in value):
        raise PaperExecutionError("CURRENT_ORDERS_UNAVAILABLE")
    return value


async def _account(broker):
    status = await broker.account_status()
    if not status.get("verified") or status.get("trd_env") != "SIMULATE" or not status.get("account_id"):
        raise PaperExecutionError("NON_SIMULATE_ACCOUNT")
    return str(status["account_id"])


async def _portfolio(broker, account):
    snapshot = await broker.portfolio()
    if snapshot.account_id != account:
        raise PaperExecutionError("PAPER_ACCOUNT_MISMATCH")
    return snapshot


async def _recover(conn, broker, account, current):
    """Repair never-sent audit; otherwise require terminal evidence + holdings."""
    rows = await asyncio.to_thread(_rows, conn, account)
    history = None
    for row in rows:
        payload = json.loads(row["payload"])
        if row["resolved"] and not payload.get("audit_repair_needed"):
            continue
        decision = RiskDecision.model_validate(payload["decision"])
        execution = OrderExecution.model_validate(payload["execution"]) if payload.get("execution") else None
        never_sent = row["state"] in {"PREPARED", "NOT_SENT"}
        resolved = bool(row["resolved"])
        if not resolved and not never_sent:
            order_id = execution.order_id if execution else ""
            def matches(o):
                return (str(o.get("order_id", "")) == order_id if order_id else
                        o.get("remark") == order_remark(row["key"]))
            evidence = [o for o in current if matches(o)]
            if not evidence:
                if history is None:
                    history = _orders(await broker.history_orders())
                evidence = [o for o in history if matches(o)]
            # A contradictory/nonterminal current row must dominate older history.
            if len(evidence) != 1 or _status(evidence[0]) not in TERMINAL:
                continue
            observed = evidence[0]
            await _portfolio(broker, account)  # after evidence, never a sizing snapshot
            status = _status(observed)
            execution = OrderExecution(
                status="filled" if status in {"FILLED", "FILLED_ALL"} else
                       "cancelled" if status.startswith(("CANCEL", "DELETE")) else "failed",
                order_id=str(observed.get("order_id") or order_id), dry_run=False,
                message=f"terminal broker evidence: {status}",
                filled_quantity=observed.get("filled_quantity"),
                filled_price=observed.get("filled_price"),
                filled_at=observed.get("filled_at"),
            )
            payload["execution"] = execution.model_dump(mode="json")
            payload["audit_repair_needed"] = True
            # Persist evidence before attempting any audit repair.
            await _persist(conn, account, row["key"], row["fingerprint"], "TERMINAL",
                           False, payload, row["actor"])
            resolved = True
        elif never_sent:
            # No send was committed, even if a synthetic failed execution exists.
            # Audit repair needs no broker evidence. Still never resend this key.
            resolved = True
        if payload.get("ledger") == "unavailable":
            payload["ledger"] = await _ledger(decision_ledger.record_decision, decision, row["actor"])
        if execution:
            payload["ledger_execution"] = await _ledger(
                decision_ledger.record_execution, decision, execution, row["actor"])
        payload["audit_repair_needed"] = (payload.get("ledger") == "unavailable" or
                                          payload.get("ledger_execution") == "unavailable")
        await _persist(conn, account, row["key"], row["fingerprint"], "NOT_SENT" if never_sent else "TERMINAL",
                       resolved and not payload["audit_repair_needed"], payload, row["actor"])
    remaining = await asyncio.to_thread(_rows, conn, account)
    return [r for r in remaining if not r["resolved"] or json.loads(r["payload"]).get("audit_repair_needed")]


async def _critical(intent, broker, actor, decision_id, run_id=None):
    conn, handle = await asyncio.to_thread(_open_store)
    try:
        account = await _account(broker)
        rows = await asyncio.to_thread(_rows, conn, account)
        if intent is not None and not intent.dry_run:
            for row in rows:
                if row["key"] == intent.idempotency_key:
                    if row["fingerprint"] != _fingerprint(intent) or row["actor"] != actor:
                        raise PaperExecutionError("IDEMPOTENCY_CONFLICT")
                    if row["state"] == "PREPARED":
                        raise PaperExecutionError("IDEMPOTENCY_UNRESOLVED")
                    payload = json.loads(row["payload"])
                    payload["reused"] = True
                    if row["state"] == "MAY_HAVE_SENT" and not payload.get("execution"):
                        payload["execution"] = OrderExecution(status="unknown", dry_run=False,
                            message="durable pre-send exists; recovery required").model_dump(mode="json")
                    return payload
        current = _orders(await broker.current_orders())
        unresolved = await _recover(conn, broker, account, current)
        # History recovery may itself refresh broker state. Its earlier current
        # snapshot is not an approval snapshot, for either BUY or SELL.
        try:
            current = _orders(await broker.current_orders())
        except Exception as exc:
            raise PaperExecutionError("CURRENT_ORDERS_UNAVAILABLE") from exc
        portfolio = await _portfolio(broker, account)
        if intent is None:
            return {"unresolved": len(unresolved)}
        code = None
        if any(_status(o) not in TERMINAL for o in current):
            code = "PENDING_ORDERS"
        elif unresolved:
            code = "AUDIT_REPAIR_REQUIRED" if any(
                json.loads(r["payload"]).get("audit_repair_needed") and r["state"] != "MAY_HAVE_SENT"
                for r in unresolved) else "UNRESOLVED_EXECUTION"
        try:
            kill = await risk_gate.get_kill_switch()
        except risk_gate.RiskStateUnavailable:
            code = "RISK_STATE_UNAVAILABLE"
        decision = (_reject(intent, decision_id, code, account) if code else
                    risk_gate.evaluate_order(decision_id, intent, portfolio, RiskLimits.from_settings(), kill))
        payload = {"decision": decision.model_dump(mode="json"), "execution": None,
                   "ledger": "unavailable", "audit_repair_needed": True, "reused": False,
                   "run_id": run_id}
        key = intent.idempotency_key
        fingerprint = _fingerprint(intent)
        # Dry runs belong only in the decision ledger: no executable key is
        # reserved, and legacy/unresolved keys (including "dry:...") stay intact.
        if not intent.dry_run:
            await _persist(conn, account, key, fingerprint, "PREPARED", True, payload, actor)
        payload["ledger"] = await _ledger(decision_ledger.record_decision, decision, actor)
        payload["audit_repair_needed"] = payload["ledger"] == "unavailable"
        if not decision.approved or payload["audit_repair_needed"] or intent.dry_run:
            if decision.approved:
                payload["execution"] = OrderExecution(
                    status="failed" if payload["audit_repair_needed"] else "dry_run",
                    message="decision ledger unavailable; not sent" if payload["audit_repair_needed"] else "dry run; not sent",
                    dry_run=intent.dry_run).model_dump(mode="json")
            if not intent.dry_run:
                await _persist(conn, account, key, fingerprint, "NOT_SENT", True, payload, actor)
            return payload
        # Durable point of no automatic retry, committed BEFORE broker invocation.
        payload["audit_repair_needed"] = True
        await _persist(conn, account, key, fingerprint, "MAY_HAVE_SENT", False, payload, actor)
        try:
            execution = await broker.execute(intent)
            if execution.status not in {"submitted", "filled", "partially_filled", "failed", "cancelled", "unknown"}:
                execution = execution.model_copy(update={"status": "unknown", "dry_run": False})
        except Exception:
            execution = OrderExecution(status="unknown", message="broker outcome uncertain; recovery required", dry_run=False)
        payload["execution"] = execution.model_dump(mode="json")
        payload["audit_repair_needed"] = True
        try:
            await _persist(conn, account, key, fingerprint, "OUTCOME", False, payload, actor)
            payload["ledger_execution"] = await _ledger(decision_ledger.record_execution, decision, execution, actor)
            payload["audit_repair_needed"] = payload["ledger_execution"] == "unavailable"
            await _persist(conn, account, key, fingerprint, "OUTCOME", False, payload, actor)
        except PaperExecutionError:
            # The committed MAY_HAVE_SENT row continues blocking after restart.
            # Return the actual observed outcome, never relabel acceptance as failure.
            payload["audit_repair_needed"] = True
            payload["storage_error"] = "STORAGE_UNAVAILABLE"
        return payload
    finally:
        await asyncio.to_thread(_close_store, conn, handle)


class _SettlementTask(asyncio.Task):
    """Defer cancellation at the critical boundary, including runner shutdown.

    A shield alone cannot protect a task from asyncio.run cancelling it directly.
    Do not forward cancel() to its awaited future: to_thread would lose its return
    value while the SDK/SQLite worker kept running. The critical coroutine awaits
    those workers inline on this same loop, persists the outcome, and closes the
    store before cancellation is delivered. Repeated requests cannot interrupt
    that settlement, including an open_store whose handles have not returned yet.
    """
    def __init__(self, coro):
        self._deferred_cancel = None
        super().__init__(self._settle(coro), loop=asyncio.get_running_loop())

    def cancel(self, msg=None):
        if self.done():
            return False
        if self._deferred_cancel is None:
            self._deferred_cancel = asyncio.CancelledError(msg) if msg is not None else asyncio.CancelledError()
        return True

    async def _settle(self, coro):
        try:
            return await coro
        finally:
            if self._deferred_cancel is not None:
                raise self._deferred_cancel


async def _joined(coro):
    task = _SettlementTask(coro)
    cancelled = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            if cancelled is None:
                cancelled = exc
        except Exception:
            break
    if cancelled is not None:
        # Consume errors so cancellation cannot leave an unobserved task behind.
        if not task.cancelled():
            task.exception()
        raise cancelled
    return task.result()


async def submit_paper(intent: OrderIntent, *, broker=None, actor="agent", decision_id=None, run_id=None):
    if not intent.dry_run and not intent.idempotency_key.strip():
        raise PaperExecutionError("IDEMPOTENCY_KEY_REQUIRED")
    return await _joined(_critical(intent, broker or PaperBroker(), actor, decision_id or str(uuid.uuid4()), run_id))


def load_run_results(run_id: str) -> list[dict]:
    """Read durable outcomes if a crash prevented runtime journal publication."""
    db, _ = storage_paths()
    if not db.exists():
        return []
    conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
    try:
        rows = conn.execute("SELECT state,payload FROM submissions WHERE actor='agent-runtime'").fetchall()
        results = []
        for state, raw in rows:
            payload = json.loads(raw)
            if payload.get("run_id") != run_id:
                continue
            if state == "MAY_HAVE_SENT" and not payload.get("execution"):
                payload["execution"] = OrderExecution(status="unknown", dry_run=False,
                    message="durable pre-send exists; recovery required").model_dump(mode="json")
            results.append(payload)
        return results
    finally:
        conn.close()


async def recover_paper(*, broker=None):
    """Operator/internal recovery; no force-clear and no order placement."""
    return await _joined(_critical(None, broker or PaperBroker(), "recovery", ""))
