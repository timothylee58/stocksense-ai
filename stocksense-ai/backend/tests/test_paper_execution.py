import asyncio
import fcntl
import json
import multiprocessing
import sqlite3
import threading
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app.schemas.risk import KillSwitchState, OrderExecution, PortfolioPosition, PortfolioSnapshot
from app.services import decision_ledger, risk_gate
from test_paper_safety import intent


class Broker:
    def __init__(self):
        self.sent = []
        self.orders = []
        self.history = []
        self.snap = PortfolioSnapshot(account_id="PAPER", equity=100000, cash=100000,
                                      day_pnl=0, peak_equity=100000)
        self.error = None
        self.entered = None
        self.release = None
        self.reads = []

    async def account_status(self):
        return {"account_id": "PAPER", "trd_env": "SIMULATE", "verified": True}

    async def current_orders(self):
        self.reads.append("current")
        return self.orders.copy()

    async def history_orders(self):
        return self.history.copy()

    async def portfolio(self):
        self.reads.append("portfolio")
        return self.snap

    async def execute(self, order):
        from app.data.moomoo_trade_client import order_remark
        self.sent.append(order)
        if self.entered:
            self.entered.set()
            await self.release.wait()
        if self.error:
            raise self.error
        self.orders.append({"order_id": "B1", "status": "SUBMITTED",
                            "remark": order_remark(order.idempotency_key)})
        return OrderExecution(status="submitted", order_id="B1", dry_run=False)


@pytest.fixture
def safety(monkeypatch, tmp_path):
    from app.services import paper_execution as service
    settings = SimpleNamespace(decision_ledger_jsonl=str(tmp_path / "ledger.jsonl"))
    monkeypatch.setattr(service, "get_settings", lambda: settings)
    monkeypatch.setattr(decision_ledger, "get_settings", lambda: settings)
    monkeypatch.setattr(decision_ledger, "get_ch_client", lambda: None)

    async def kill():
        return KillSwitchState()
    monkeypatch.setattr(risk_gate, "get_kill_switch", kill)
    return service, Broker()


def test_same_key_replays_and_mismatch_conflicts(safety):
    service, broker = safety
    async def run():
        order = intent()
        first = await service.submit_paper(order, broker=broker)
        assert first["execution"]["order_id"] == "B1"
        replay = await service.submit_paper(order, broker=broker)
        assert replay["execution"] == first["execution"]
        assert replay["reused"] is True
        with pytest.raises(service.PaperExecutionError, match="IDEMPOTENCY_CONFLICT"):
            await service.submit_paper(order.model_copy(update={"quantity": 2}), broker=broker)
        assert len(broker.sent) == 1
    asyncio.run(run())


@pytest.mark.parametrize("status", ["SUBMITTED", "FILLED_PART", "CANCELLING_ALL", "unrecognized", ""])
@pytest.mark.parametrize("side", ["BUY", "SELL"])
def test_current_external_pending_blocks_even_when_history_empty(safety, status, side):
    service, broker = safety
    broker.orders = [{"order_id": "external", "status": status}]
    result = asyncio.run(service.submit_paper(intent(side=side), broker=broker))
    assert "PENDING_ORDERS" in result["decision"]["reason_codes"]
    assert not broker.sent


def test_timeout_restart_absence_never_resends_or_unblocks(safety):
    service, broker = safety
    broker.error = TimeoutError("accepted response lost")
    async def run():
        order = intent()
        first = await service.submit_paper(order, broker=broker)
        assert first["execution"]["status"] == "unknown"
        fresh = Broker()  # no process memory or order history
        retry = await service.submit_paper(order, broker=fresh)
        assert retry["execution"]["status"] == "unknown"
        other = await service.submit_paper(intent(idempotency_key="new"), broker=fresh)
        assert "UNRESOLVED_EXECUTION" in other["decision"]["reason_codes"]
        assert not fresh.sent
    asyncio.run(run())


def test_ledger_failure_preserves_acceptance_and_requires_repair(safety, monkeypatch):
    service, broker = safety
    original = decision_ledger.record_execution
    monkeypatch.setattr(decision_ledger, "record_execution", lambda *args: "unavailable")
    async def run():
        order = intent()
        first = await service.submit_paper(order, broker=broker)
        assert first["execution"]["order_id"] == "B1"
        assert first["audit_repair_needed"] is True
        broker.orders[0].update(status="CANCELLED_PART", filled_quantity=0.5, filled_price=99.0)
        blocked = await service.submit_paper(intent(idempotency_key="next"), broker=broker)
        assert "AUDIT_REPAIR_REQUIRED" in blocked["decision"]["reason_codes"]
        monkeypatch.setattr(decision_ledger, "record_execution", original)
        recovery = await service.recover_paper(broker=broker)
        assert recovery["unresolved"] == 0
        replay = await service.submit_paper(order, broker=broker)
        assert replay["execution"]["filled_quantity"] == 0.5
        assert replay["execution"]["filled_price"] == 99.0
        assert replay["execution"]["status"] == "cancelled"
        assert len(broker.sent) == 1
        assert broker.reads[-1] == "portfolio"
    asyncio.run(run())


@pytest.mark.parametrize("approved", [True, False], ids=["approved-synthetic-failure", "risk-rejected-no-execution"])
def test_never_sent_audit_repairs_after_repeated_ledger_outage(safety, monkeypatch, approved):
    service, broker = safety
    original_decision = decision_ledger.record_decision
    original_execution = decision_ledger.record_execution
    monkeypatch.setattr(decision_ledger, "record_decision", lambda *args: "unavailable")
    monkeypatch.setattr(decision_ledger, "record_execution", lambda *args: "unavailable")
    history_calls = []

    async def history():
        history_calls.append(True)
        return []
    broker.history_orders = history
    if not approved:
        broker.snap.day_pnl = None

    async def run():
        order = intent()
        first = await service.submit_paper(order, broker=broker, actor="owner",
                                           decision_id="original-decision", run_id="original-run")
        assert first["decision"]["approved"] is approved
        assert first["ledger"] == "unavailable" and first["audit_repair_needed"] is True
        if approved:
            assert first["execution"]["status"] == "failed"
            assert first["execution"]["order_id"] == ""
            assert "not sent" in first["execution"]["message"]
        else:
            assert "RISK_HISTORY_UNAVAILABLE" in first["decision"]["reason_codes"]
            assert first["execution"] is None
        original_row = _stored_rows(service)[0]
        assert original_row["state"] == "NOT_SENT"
        broker.snap.day_pnl = 0
        outage_rows = []
        for _ in range(2):
            assert (await service.recover_paper(broker=broker))["unresolved"] == 1
            outage_rows.append(_stored_rows(service)[0])
            replay = await service.submit_paper(order, broker=broker, actor="owner",
                                                decision_id="retry-decision", run_id="retry-run")
            assert replay["reused"] is True and replay["audit_repair_needed"] is True
            assert replay["decision"] == first["decision"]
            assert replay["execution"] == first["execution"]
            assert not broker.sent

        monkeypatch.setattr(decision_ledger, "record_decision", original_decision)
        monkeypatch.setattr(decision_ledger, "record_execution", original_execution)
        assert (await service.recover_paper(broker=broker))["unresolved"] == 0
        repaired = _stored_rows(service)[0]
        assert repaired["resolved"] == 1
        for row in outage_rows + [repaired]:
            assert row["state"] == "NOT_SENT"
            for field in ("account", "env", "key", "fingerprint", "actor"):
                assert row[field] == original_row[field]
            payload = json.loads(row["payload"])
            assert payload["decision"] == first["decision"]
            assert payload["execution"] == first["execution"]
            assert payload["run_id"] == "original-run"
        assert all(not row["resolved"] for row in outage_rows)
        replay = await service.submit_paper(order, broker=broker, actor="owner")
        assert replay["reused"] is True and replay["audit_repair_needed"] is False
        assert replay["decision"] == first["decision"]
        assert replay["execution"] == first["execution"]
        assert replay["ledger"] == "jsonl"
        audit = decision_ledger.list_decisions()
        expected = [("decision", "approved"), ("execution", "failed")] if approved else [("decision", "rejected")]
        assert sorted((row["event_type"], row["status"]) for row in audit) == expected
        assert all(row["decision_id"] == "original-decision" and row["actor"] == "owner" for row in audit)
        assert not broker.sent and not history_calls

        fresh = await service.submit_paper(intent(idempotency_key="fresh"), broker=broker)
        assert fresh["decision"]["approved"] is True
        assert fresh["execution"]["status"] == "submitted"
        assert [sent.idempotency_key for sent in broker.sent] == ["fresh"]
        assert not history_calls

    asyncio.run(run())


def test_cancellation_waits_for_send_and_keeps_lock(safety):
    service, broker = safety
    async def run():
        broker.entered, broker.release = asyncio.Event(), asyncio.Event()
        task = asyncio.create_task(service.submit_paper(intent(), broker=broker))
        await asyncio.wait_for(broker.entered.wait(), 2)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        with pytest.raises(service.PaperExecutionError, match="EXECUTION_BUSY"):
            await service.submit_paper(intent(idempotency_key="other"), broker=Broker())
        broker.release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        replay = await service.submit_paper(intent(), broker=broker)
        assert replay["execution"]["order_id"] == "B1"
        assert len(broker.sent) == 1
    asyncio.run(run())


def _hold_lock(path, ready, release):
    with open(path, "a") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        ready.set()
        release.wait(5)


def _crash_during_submit():
    import os
    from app.services import paper_execution as service
    broker = Broker()
    async def crash(order):
        os._exit(17)  # committed MAY_HAVE_SENT survives abrupt process death
    broker.execute = crash
    asyncio.run(service.submit_paper(intent(), broker=broker))


def test_restart_after_process_death_never_resends(safety):
    service, broker = safety
    process = multiprocessing.get_context("fork").Process(target=_crash_during_submit)
    process.start()
    process.join(5)
    assert process.exitcode == 17
    async def run():
        replay = await service.submit_paper(intent(), broker=broker)
        assert replay["execution"]["status"] == "unknown"
        assert not broker.sent
        other = await service.submit_paper(intent(idempotency_key="after-restart"), broker=broker)
        assert "UNRESOLVED_EXECUTION" in other["decision"]["reason_codes"]
    asyncio.run(run())


def test_pre_send_commit_failure_never_calls_broker(safety, monkeypatch):
    service, broker = safety
    original = service._save
    def fail_commit(conn, account, key, fingerprint, state, resolved, payload, actor):
        if state == "MAY_HAVE_SENT":
            raise OSError("disk full")
        return original(conn, account, key, fingerprint, state, resolved, payload, actor)
    monkeypatch.setattr(service, "_save", fail_commit)
    with pytest.raises(service.PaperExecutionError, match="STORAGE_UNAVAILABLE"):
        asyncio.run(service.submit_paper(intent(), broker=broker))
    assert not broker.sent
    with pytest.raises(service.PaperExecutionError, match="IDEMPOTENCY_UNRESOLVED"):
        asyncio.run(service.submit_paper(intent(), broker=broker))


def test_multiprocess_lock_blocks_submission(safety):
    service, broker = safety
    # Fork inherits the offline audit guard; child holds a real OS lock.
    ctx = multiprocessing.get_context("fork")
    ready, release = ctx.Event(), ctx.Event()
    _, lock = service.storage_paths()
    process = ctx.Process(target=_hold_lock, args=(str(lock), ready, release))
    process.start()
    try:
        assert ready.wait(3)
        with pytest.raises(service.PaperExecutionError, match="EXECUTION_BUSY"):
            asyncio.run(service.submit_paper(intent(), broker=broker))
        assert not broker.sent
    finally:
        release.set()
        process.join(5)
    assert process.exitcode == 0


def test_missing_key_dry_run_and_unavailable_storage(safety, monkeypatch, tmp_path):
    service, broker = safety
    async def run():
        with pytest.raises(service.PaperExecutionError, match="IDEMPOTENCY_KEY_REQUIRED"):
            await service.submit_paper(intent(idempotency_key=""), broker=broker)
        dry = await service.submit_paper(intent(dry_run=True, idempotency_key=""), broker=broker)
        assert dry["execution"]["status"] == "dry_run"
        blocked = tmp_path / "not-a-directory"
        blocked.write_text("blocked")
        monkeypatch.setattr(service, "storage_paths", lambda: (blocked / "db", blocked / "lock"))
        with pytest.raises(service.PaperExecutionError, match="STORAGE_UNAVAILABLE"):
            await service.submit_paper(intent(), broker=broker)
        assert not broker.sent
    asyncio.run(run())


def test_api_and_runtime_share_the_same_inflight_lock(safety, monkeypatch):
    import httpx
    from fastapi import FastAPI
    from app.api.routes import trading
    from app.agents.bindings import RuntimePaperBroker
    service, broker = safety
    monkeypatch.setattr(service, "PaperBroker", lambda: broker)
    monkeypatch.setattr(trading, "settings", SimpleNamespace(admin_api_token="test"))
    app = FastAPI()
    app.include_router(trading.router)
    class Bindings:
        async def safety_account(self):
            return await broker.account_status()
        async def current_orders(self):
            return await broker.current_orders()
        async def portfolio(self, agent_id):
            return await broker.portfolio()
        async def open_orders(self, agent_id):
            return await broker.history_orders()
        async def place_order(self, agent_id, order, decision_id):
            return await broker.execute(order)
    async def run():
        broker.entered, broker.release = asyncio.Event(), asyncio.Event()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://offline") as client:
            task = asyncio.create_task(client.post("/trading/orders", json=intent().model_dump(mode="json"),
                                                    headers={"X-Admin-Token": "test"}))
            await asyncio.wait_for(broker.entered.wait(), 2)
            with pytest.raises(service.PaperExecutionError, match="EXECUTION_BUSY"):
                await service.submit_paper(intent(idempotency_key="runtime"), broker=RuntimePaperBroker(Bindings(), "runtime"))
            broker.release.set()
            assert (await task).json()["execution"]["order_id"] == "B1"
            assert len(broker.sent) == 1
    asyncio.run(run())


def test_may_have_sent_is_committed_before_broker_call(safety):
    import sqlite3
    service, broker = safety
    observed = []
    async def inspect(order):
        db, _ = service.storage_paths()
        with sqlite3.connect(db) as connection:
            observed.append(connection.execute("SELECT state,payload FROM submissions WHERE key='stable'").fetchone())
        raise TimeoutError("response lost")
    broker.execute = inspect
    result = asyncio.run(service.submit_paper(intent(), broker=broker))
    assert result["execution"]["status"] == "unknown"
    assert observed[0][0] == "MAY_HAVE_SENT"
    payload = json.loads(observed[0][1])
    assert payload["decision"]["approved"] is True
    assert payload["audit_repair_needed"] is True


def test_post_outcome_storage_failure_returns_actual_acceptance(safety, monkeypatch):
    service, broker = safety
    original = service._save
    def fail_outcome(conn, account, key, fingerprint, state, resolved, payload, actor):
        if state == "OUTCOME":
            raise OSError("disk failed")
        return original(conn, account, key, fingerprint, state, resolved, payload, actor)
    monkeypatch.setattr(service, "_save", fail_outcome)
    result = asyncio.run(service.submit_paper(intent(), broker=broker))
    assert result["execution"]["order_id"] == "B1"
    assert result["audit_repair_needed"] is True
    replay = asyncio.run(service.submit_paper(intent(), broker=Broker()))
    assert replay["execution"]["status"] == "unknown"


def test_unknown_terminal_evidence_requires_exact_match(safety):
    from app.data.moomoo_trade_client import order_remark
    service, broker = safety
    broker.error = TimeoutError()
    async def run():
        await service.submit_paper(intent(), broker=broker)
        broker.history = [{"order_id": "wrong", "remark": "stocksense:wrong", "status": "FILLED_ALL"}]
        assert (await service.recover_paper(broker=broker))["unresolved"] == 1
        broker.history[0]["remark"] = order_remark("stable")
        broker.history[0].update(filled_quantity=1, filled_price=99)
        assert (await service.recover_paper(broker=broker))["unresolved"] == 0
        result = await service.submit_paper(intent(), broker=broker)
        assert result["execution"]["order_id"] == "wrong"
        assert result["execution"]["filled_price"] == 99
    asyncio.run(run())


def test_relative_store_is_anchored_to_canonical_backend(monkeypatch):
    from pathlib import Path
    from app.services import paper_execution as service
    monkeypatch.setattr(service, "get_settings", lambda: SimpleNamespace(decision_ledger_jsonl="data/decisions.jsonl"))
    db, lock = service.storage_paths()
    expected = Path(__file__).resolve().parents[1] / "data"
    assert db.parent == lock.parent == expected


def _stored_rows(service):
    db, _ = service.storage_paths()
    conn = sqlite3.connect(db)
    try:
        conn.row_factory = sqlite3.Row
        return service._rows(conn, "PAPER")
    finally:
        conn.close()


def test_dry_run_cannot_clear_an_unknown_executable_key(safety):
    service, broker = safety
    broker.error = TimeoutError("accepted response lost")

    async def run():
        await service.submit_paper(intent(idempotency_key="dry:D"), broker=broker)
        before = _stored_rows(service)
        dry = await service.submit_paper(intent(dry_run=True), broker=broker, decision_id="D")
        assert dry["decision"]["approved"] is False
        assert _stored_rows(service) == before
        broker.error = None
        other = await service.submit_paper(intent(idempotency_key="new"), broker=broker)
        assert "UNRESOLVED_EXECUTION" in other["decision"]["reason_codes"]
        assert len(broker.sent) == 1
        assert any(row["decision_id"] == "D" and row["dry_run"]
                   for row in decision_ledger.list_decisions())

    asyncio.run(run())


def test_dry_run_is_audited_without_reserving_an_executable_key(safety):
    service, broker = safety

    async def run():
        dry = await service.submit_paper(intent(dry_run=True), broker=broker, decision_id="D")
        assert dry["execution"]["status"] == "dry_run"
        assert _stored_rows(service) == []
        audit = decision_ledger.list_decisions()
        assert len(audit) == 1 and audit[0]["decision_id"] == "D" and audit[0]["dry_run"]
        real = await service.submit_paper(intent(idempotency_key="dry:D"), broker=broker)
        assert real["execution"]["order_id"] == "B1"
        assert len(broker.sent) == 1

    asyncio.run(run())


@pytest.mark.parametrize("conflict", ["fingerprint", "actor", "decision", "PREPARED", "NOT_SENT", "resolved"])
def test_save_rejects_conflicting_identity_and_state_transitions(safety, conflict):
    service, broker = safety
    asyncio.run(service.submit_paper(intent(), broker=broker))
    before = _stored_rows(service)
    row = before[0]
    payload = json.loads(row["payload"])
    fingerprint, actor, state, resolved = row["fingerprint"], row["actor"], "OUTCOME", False
    if conflict == "fingerprint":
        fingerprint = "different-intent"
    elif conflict == "actor":
        actor = "different-actor"
    elif conflict == "decision":
        payload["decision"]["decision_id"] = "different-decision"
    elif conflict == "resolved":
        resolved = True  # an observed submission is not terminal evidence
    else:
        state, resolved = conflict, True
    conn, handle = service._open_store()
    try:
        with pytest.raises(service.PaperExecutionError, match="IDEMPOTENCY_CONFLICT"):
            service._save(conn, "PAPER", "stable", fingerprint, state, resolved, payload, actor)
        assert service._rows(conn, "PAPER") == before
    finally:
        service._close_store(conn, handle)


def test_replay_rejects_a_different_actor(safety):
    service, broker = safety

    async def run():
        order = intent()
        await service.submit_paper(order, broker=broker, actor="owner")
        with pytest.raises(service.PaperExecutionError, match="IDEMPOTENCY_CONFLICT"):
            await service.submit_paper(order, broker=broker, actor="other")
        assert len(broker.sent) == 1

    asyncio.run(run())


@pytest.mark.parametrize("side", ["BUY", "SELL"])
@pytest.mark.parametrize("refresh", ["pending", "raises", "malformed"])
def test_recovery_refreshes_current_orders_before_risk_approval(safety, monkeypatch, side, refresh):
    from app.data.moomoo_trade_client import order_remark
    service, broker = safety
    broker.snap.positions = [PortfolioPosition(ticker="AAPL", quantity=10, market_value=1000)]
    broker.error = TimeoutError("accepted response lost")
    asyncio.run(service.submit_paper(intent(idempotency_key="old"), broker=broker))
    broker.error = None
    calls = []
    recovered = False

    async def history():
        nonlocal recovered
        recovered = True
        calls.append("history")
        return [{"order_id": "old-order", "remark": order_remark("old"), "status": "CANCELLED_ALL"},
                {"order_id": "external", "status": "SUBMITTED"}]

    async def current():
        calls.append("current")
        if not recovered:
            return []
        if refresh == "raises":
            raise OSError("refresh unavailable")
        if refresh == "malformed":
            return None
        return [{"order_id": "external", "status": "SUBMITTED"}]

    original_evaluate = risk_gate.evaluate_order
    evaluated = []
    def evaluate(*args):
        evaluated.append(True)
        return original_evaluate(*args)
    monkeypatch.setattr(risk_gate, "evaluate_order", evaluate)
    broker.history_orders, broker.current_orders = history, current
    if refresh == "pending":
        result = asyncio.run(service.submit_paper(intent(side=side, idempotency_key="next"), broker=broker))
        assert "PENDING_ORDERS" in result["decision"]["reason_codes"]
    else:
        with pytest.raises(service.PaperExecutionError, match="CURRENT_ORDERS_UNAVAILABLE"):
            asyncio.run(service.submit_paper(intent(side=side, idempotency_key="next"), broker=broker))
    assert calls == ["current", "history", "current"]
    assert not evaluated
    assert len(broker.sent) == 1


def _lock_is_held(service):
    _, lock = service.storage_paths()
    with lock.open("a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return False


@pytest.mark.parametrize("shutdown", [False, True], ids=["direct-cancel", "asyncio-run-shutdown"])
@pytest.mark.parametrize("stage", ["open", "pre_send", "execute", "outcome", "ledger", "close"])
def test_cancellation_joins_real_workers_and_persists_before_unlock(safety, monkeypatch, stage, shutdown):
    service, broker = safety
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    shutdown_seen = threading.Event()
    critical, stores, at_close, lock_checks, pending_checks, controller_errors = [], [], [], [], [], []
    original_critical, original_open = service._critical, service._open_store
    original_save, original_close = service._save, service._close_store
    original_ledger = decision_ledger.record_execution

    def pause():
        if entered.is_set():
            return
        entered.set()
        assert release.wait(5), "test did not release blocked worker"
        finished.set()

    async def track(*args, **kwargs):
        critical.append(asyncio.current_task())
        return await original_critical(*args, **kwargs)

    def open_store():
        conn, handle = original_open()
        stores.append((conn, handle))
        if stage == "open":
            pause()
        return conn, handle

    def save(conn, account, key, fingerprint, state, resolved, payload, actor):
        if (stage, state) in {("pre_send", "MAY_HAVE_SENT"), ("outcome", "OUTCOME")}:
            pause()
        return original_save(conn, account, key, fingerprint, state, resolved, payload, actor)

    def execute(order):
        broker.sent.append(order)
        if stage == "execute":
            pause()
        return OrderExecution(status="partially_filled", order_id="THREAD-1", dry_run=False,
                              filled_quantity=0.5, filled_price=99.0)

    def ledger(*args):
        if stage == "ledger":
            pause()
        return original_ledger(*args)

    def close_store(conn, handle):
        if stage == "close":
            pause()
        # A separate connection proves the outcome was committed before unlock.
        at_close.append((finished.is_set(), _stored_rows(service)))
        original_close(conn, handle)

    monkeypatch.setattr(service, "_critical", track)
    monkeypatch.setattr(service, "_open_store", open_store)
    monkeypatch.setattr(service, "_save", save)
    monkeypatch.setattr(service, "_close_store", close_store)
    monkeypatch.setattr(decision_ledger, "record_execution", ledger)
    monkeypatch.setattr(service.paper_broker, "execute_order", execute)
    # Use the production to_thread adapter, not a coroutine pretending to be an SDK worker.
    broker.execute = service.PaperBroker().execute

    async def shutdown_sentinel():
        try:
            await asyncio.Event().wait()
        finally:
            shutdown_seen.set()

    def shutdown_controller(loop):
        try:
            assert shutdown_seen.wait(3), "asyncio.run did not cancel pending tasks"
            for _ in range(2):
                delivered = threading.Event()
                loop.call_soon_threadsafe(critical[0].cancel, "repeat cancellation")
                loop.call_soon_threadsafe(delivered.set)
                assert delivered.wait(2)
            lock_checks.append(_lock_is_held(service))
            pending_checks.append(not critical[0].done())
        except BaseException as exc:
            controller_errors.append(exc)
        finally:
            release.set()

    controller = None
    async def run():
        nonlocal controller
        task = asyncio.create_task(service.submit_paper(intent(), broker=broker))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            if shutdown:
                asyncio.create_task(shutdown_sentinel())
                await asyncio.sleep(0)  # sentinel must be waiting when asyncio.run exits
                controller = threading.Thread(target=shutdown_controller, args=(asyncio.get_running_loop(),))
                controller.start()
                return task  # real asyncio.run shutdown cancels *all* pending tasks
            for _ in range(3):
                critical[0].cancel("direct inner cancellation")
                await asyncio.sleep(0)
            lock_checks.append(_lock_is_held(service))
            pending_checks.append(not critical[0].done())
        finally:
            if not shutdown or controller is None:
                release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        return task

    try:
        task = asyncio.run(run())
        if controller:
            controller.join(5)
            assert not controller.is_alive()
        assert not controller_errors
        assert task.cancelled()
        assert lock_checks == [True]
        assert pending_checks == [True], "critical task stopped before joining its worker"
        assert len(at_close) == 1 and at_close[0][0], "store closed before worker completed"
        assert all(handle.closed for _, handle in stores), "cancelled open_store leaked its lock"
        row = at_close[0][1][0]
        payload = json.loads(row["payload"])
        assert row["state"] == "OUTCOME" and not row["resolved"]
        assert payload["execution"]["order_id"] == "THREAD-1"
        assert payload["execution"]["status"] == "partially_filled"
        assert payload["execution"]["filled_quantity"] == 0.5
        assert payload["execution"]["filled_price"] == 99.0
        assert payload["audit_repair_needed"] is False
        assert not _lock_is_held(service)
        replay = asyncio.run(service.submit_paper(intent(), broker=Broker()))
        assert replay["execution"] == payload["execution"]
        assert len(broker.sent) == 1
    finally:
        release.set()
        if controller:
            controller.join(5)
        # Red versions can leak a descriptor when cancellation loses open_store's return value.
        for conn, handle in stores:
            if not handle.closed:
                original_close(conn, handle)


def test_direct_inner_cancellation_keeps_async_broker_on_its_loop(safety):
    service, broker = safety
    critical = []
    original_execute = broker.execute

    async def execute(order):
        critical.append(asyncio.current_task())
        return await original_execute(order)
    broker.execute = execute

    async def run():
        broker.entered, broker.release = asyncio.Event(), asyncio.Event()
        task = asyncio.create_task(service.submit_paper(intent(), broker=broker))
        try:
            await asyncio.wait_for(broker.entered.wait(), 2)
            for _ in range(3):
                critical[0].cancel()
                await asyncio.sleep(0)
            assert _lock_is_held(service)
        finally:
            broker.release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        replay = await service.submit_paper(intent(), broker=broker)
        assert replay["execution"]["order_id"] == "B1"
        assert len(broker.sent) == 1

    asyncio.run(run())


def test_kill_and_history_unavailable_block_inside_coordinator(safety, monkeypatch):
    service, broker = safety
    async def run():
        broker.snap.day_pnl = None
        result = await service.submit_paper(intent(), broker=broker)
        assert "RISK_HISTORY_UNAVAILABLE" in result["decision"]["reason_codes"]
        async def unavailable():
            raise risk_gate.RiskStateUnavailable()
        monkeypatch.setattr(risk_gate, "get_kill_switch", unavailable)
        result = await service.submit_paper(intent(idempotency_key="next"), broker=broker)
        assert "RISK_STATE_UNAVAILABLE" in result["decision"]["reason_codes"]
        assert not broker.sent
    asyncio.run(run())
