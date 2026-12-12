"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine,
} from "recharts";
import {
  Activity, AlertTriangle, BarChart3, Clock, RefreshCw,
  ShieldAlert, TrendingDown, TrendingUp, Wallet, XCircle,
} from "lucide-react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

type Summary = {
  demo: boolean;
  generated_at: string;
  stale?: boolean;
  stale_reason?: { code: string; message: string };
  account: {
    verified?: boolean;
    source?: string;
    trd_env?: string;
    account_id?: string;
    currency?: string;
  };
  summary: {
    equity: number | null;
    cash: number | null;
    market_value: number | null;
    day_pnl: number | null;
    day_pnl_pct: number | null;
    baseline_equity: number | null;
    total_pnl: number | null;
    total_return_pct: number | null;
    gross_exposure_pct: number | null;
    position_count: number | null;
    kill_switch_active: boolean | null;
    snapshot_storage: string | null;
    captured_at?: string | null;
  };
  positions: Array<{
    ticker: string;
    quantity: number;
    market_value: number;
    allocation_pct: number;
  }> | null;
  kill_switch: { enabled: boolean | null; reason: string; actor: string; updated_at: string | null };
  ledger: {
    total_events: number;
    decisions: number;
    approved: number;
    rejected: number;
    executions: number;
    filled: number;
    dry_run: number;
    failed: number;
    duplicate_blocked: number;
  };
};

type CurvePoint = {
  snapshot_id: string;
  equity: number;
  cash: number;
  market_value: number;
  day_pnl: number;
  captured_at: string;
};

type Rejection = {
  decision_id: string;
  ticker: string;
  side: string;
  quantity: number;
  price: number;
  notional: number;
  reason_codes: string[];
  strategy_id: string;
  actor: string;
  event_time: string;
};

type Resource<T> =
  | { status: "checking" | "unavailable"; data: null }
  | { status: "ready"; data: T };

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Endpoint unavailable");
  return response.json();
}

const GREEN = "#1F5E46";
const RED = "#A33A31";
const AMBER = "#8A6430";
const BLUE = "#4251A8";

function isNumber(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function money(v: number | null | undefined) {
  if (!isNumber(v)) return "—";
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pct(v: number | null | undefined) {
  return isNumber(v) ? `${v.toFixed(2)}%` : "—";
}

function signedPct(v: number | null | undefined) {
  return isNumber(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "—";
}

function pnlColor(v: number | null | undefined) {
  if (isNumber(v) && v > 0) return GREEN;
  if (isNumber(v) && v < 0) return RED;
  return "#3C3E44";
}

function pnlIcon(v: number | null | undefined) {
  if (isNumber(v) && v > 0) return <TrendingUp size={14} />;
  if (isNumber(v) && v < 0) return <TrendingDown size={14} />;
  return <Activity size={14} />;
}

function clock(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "--:--"
    : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function chartLabel(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function ChartTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: Array<{ value?: number | string }>;
  label?: string | number;
}) {
  if (!active || !payload?.length) return null;
  const value = payload[0]?.value;
  return (
    <div className="text-xs rounded-md px-3 py-2"
      style={{ background: "#FBFAF6", border: "1px solid rgba(31,94,70,0.25)", color: "#17191E" }}>
      <div style={{ color: "#6E7075" }}>{label}</div>
      <div style={{ color: GREEN }}>{money(typeof value === "number" ? value : null)}</div>
    </div>
  );
}

function MetricCard({
  label, value, sub, color, icon,
}: {
  label: string;
  value: string;
  sub: string;
  color: string;
  icon: React.ReactNode;
}) {
  return (
    <div className="metric-card min-w-0 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-xs tracking-wide" style={{ color: "#6E7075" }}>{label}</span>
        <span style={{ color }}>{icon}</span>
      </div>
      <div className="text-xl font-bold mt-1 break-words" style={{ color, fontFamily: "var(--font-newsreader, var(--font-display))" }}>{value}</div>
      <div className="text-xs mt-0.5" style={{ color: "#6E7075" }}>{sub}</div>
    </div>
  );
}

export default function OpsPage() {
  const [portfolio, setPortfolio] = useState<Resource<Summary>>({ status: "checking", data: null });
  const [curveResult, setCurveResult] = useState<Resource<CurvePoint[]>>({ status: "checking", data: null });
  const [rejectedResult, setRejectedResult] = useState<Resource<Rejection[]>>({ status: "checking", data: null });
  const [loading, setLoading] = useState(true);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    // Manual refresh and the timer share one owner; slow polls never overlap.
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setPortfolio({ status: "checking", data: null });
    setCurveResult({ status: "checking", data: null });
    setRejectedResult({ status: "checking", data: null });

    const isCurrent = () => request.current === controller && !controller.signal.aborted;
    const publish = async <T,>(promise: Promise<T>, update: (value: Resource<T>) => void) => {
      try {
        const data = await promise;
        if (isCurrent()) update({ status: "ready", data });
      } catch {
        if (isCurrent()) update({ status: "unavailable", data: null });
      }
    };
    const deadline = setTimeout(() => {
      if (!isCurrent()) return;
      controller.abort();
      request.current = null;
      setPortfolio((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
      setCurveResult((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
      setRejectedResult((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
      setLoading(false);
    }, 10_000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });

    await Promise.all([
      publish(readJson<Summary>("/api/portfolio/summary", controller.signal).then((body) => {
        if (!body?.summary || !body.kill_switch || !body.account || !body.ledger) {
          throw new Error("Summary unavailable");
        }
        return body;
      }), setPortfolio),
      publish(readJson<{ points: CurvePoint[] }>("/api/portfolio/equity-curve?limit=500", controller.signal).then((body) => {
        if (!Array.isArray(body?.points)) throw new Error("Equity curve unavailable");
        return body.points;
      }), setCurveResult),
      publish(readJson<{ rejections: Rejection[] }>("/api/portfolio/rejected?limit=25", controller.signal).then((body) => {
        if (!Array.isArray(body?.rejections)) throw new Error("Rejected orders unavailable");
        return body.rejections;
      }), setRejectedResult),
    ]);

    clearTimeout(deadline);
    if (isCurrent()) {
      request.current = null;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  const summary = portfolio.data;
  const s = summary?.summary;
  const positions = summary?.positions;
  const curve = curveResult.data ?? [];
  const rejections = rejectedResult.data ?? [];
  // A recorded snapshot cannot certify the current kill-switch state.
  const killActive = summary && !summary.stale ? summary.kill_switch.enabled : null;
  const killLabel = portfolio.status === "checking" ? "CHECKING"
    : portfolio.status === "unavailable" ? "UNAVAILABLE"
      : summary?.stale ? "UNKNOWN · RECORDED DATA"
        : killActive === true ? "ACTIVE" : killActive === false ? "CLEAR" : "UNKNOWN";
  const killColor = killActive === true ? RED : killActive === false ? GREEN : AMBER;
  const portfolioLabel = portfolio.status === "checking" ? "Checking portfolio…"
    : portfolio.status === "unavailable" ? "Portfolio unavailable"
      : summary?.stale ? "Recorded · current values unavailable" : "";
  const equities = curve.map((p) => p.equity).filter(isNumber);
  const minEquity = equities.length ? Math.min(...equities) : 0;
  const maxEquity = equities.length ? Math.max(...equities) : 0;
  const yPad = Math.max((maxEquity - minEquity) * 0.25, maxEquity * 0.0015, 1);
  const yDomain: [number, number] = [minEquity - yPad, maxEquity + yPad];

  return (
    <div className="min-h-screen tabular-nums" style={{ background: "#F6F4EF", fontFamily: "var(--font-inter, var(--font-sans))" }}>
      <nav aria-label="Operations navigation" className="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3 sm:px-6"
        style={{ background: "rgba(246,244,239,0.92)", backdropFilter: "blur(14px)", borderBottom: "1px solid rgba(31,94,70,0.06)" }}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <Link href="/" className="flex min-h-11 items-center gap-2">
            <span className="w-2 h-2 rounded-full" style={{ background: GREEN }} />
            <span className="serif text-lg font-semibold leading-none" style={{ color: "#17191E", fontFamily: "var(--font-newsreader, var(--font-display))" }}>StockSense <span className="text-xs tracking-[0.16em] align-middle" style={{ color: "#6E7075" }}>AI</span></span>
          </Link>
          <span className="text-xs" style={{ color: "#6E7075" }}>/ ops</span>
          <div className="flex basis-full flex-wrap items-center gap-2 sm:basis-auto">
            <Link href="/dashboard" className="inline-flex min-h-11 items-center px-3 py-2 rounded text-xs"
              style={{ color: "#6E7075", border: "1px solid rgba(23,25,30,0.12)" }}>
              DASHBOARD
            </Link>
            <Link href="/dashboard/sentiment" className="inline-flex min-h-11 items-center px-3 py-2 rounded text-xs"
              style={{ color: "#6E7075", border: "1px solid rgba(23,25,30,0.12)" }}>
              SENTIMENT
            </Link>
            <Link href="/dashboard/anomalies" className="inline-flex min-h-11 items-center px-3 py-2 rounded text-xs"
              style={{ color: "#6E7075", border: "1px solid rgba(23,25,30,0.12)" }}>
              ANOMALIES
            </Link>
            <span aria-current="page" className="min-h-11 px-3 py-2 rounded flex items-center gap-1 text-xs"
              style={{ color: GREEN, border: `1px solid ${GREEN}40`, background: `${GREEN}0f` }}>
              <ShieldAlert size={14} /> OPS
            </span>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto">
          <span className="text-xs" role="status" style={{ color: killColor }}>
            KILL SWITCH {killLabel}
          </span>
          <button onClick={() => void load()} disabled={loading} aria-busy={loading}
            className="nav-btn min-h-11 min-w-11 text-xs font-semibold px-4 py-2 rounded disabled:cursor-wait disabled:opacity-60">
            <RefreshCw size={14} className="inline mr-1.5" />{loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </nav>

      <main className="max-w-7xl mx-auto px-4 py-6 space-y-5 sm:px-6" aria-busy={loading}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="serif text-2xl font-semibold" style={{ color: "#17191E", fontFamily: "var(--font-newsreader, var(--font-display))" }}>
              Execution control
            </h1>
            <p className="text-xs mt-1 break-words" style={{ color: "#6E7075" }}>
              {summary
                ? `${summary.account.account_id || "Unknown account"} · ${summary.account.trd_env || "Unknown environment"} · ${summary.stale ? "Recorded paper data" : summary.demo ? "DEMO MODE" : "PAPER"} · snapshot ${s?.snapshot_storage ?? "unknown"}`
                : portfolioLabel}
            </p>
          </div>
          {summary && (
            <span className="text-xs" style={{ color: "#6E7075" }}>
              <Clock size={10} className="inline mr-1" />
              refreshed {clock(summary.generated_at)} · auto 30s
            </span>
          )}
        </div>

        {portfolio.status === "unavailable" && (
          <div role="status" className="card px-4 py-3 flex items-start gap-3" style={{ borderColor: `${AMBER}55`, background: `${AMBER}0d` }}>
            <AlertTriangle size={16} style={{ color: AMBER, flexShrink: 0, marginTop: 2 }} />
            <div>
              <div className="text-xs" style={{ color: AMBER }}>PORTFOLIO UNAVAILABLE</div>
              <div className="text-xs mt-1" style={{ color: "#3C3E44" }}>
                The latest summary could not be checked. Account and kill-switch state are unknown. Refresh to retry.
              </div>
            </div>
          </div>
        )}

        {summary?.stale && (
          <div className="card px-4 py-3 flex items-start gap-3" style={{ borderColor: `${AMBER}55`, background: `${AMBER}0d` }}>
            <ShieldAlert size={16} style={{ color: AMBER, flexShrink: 0, marginTop: 2 }} />
            <div>
              <div className="text-xs" style={{ color: AMBER }}>Read-only · recorded paper data</div>
              <div className="text-xs mt-1" style={{ color: "#3C3E44" }}>
                {summary.summary.captured_at
                  ? `Showing the last recorded snapshot (${new Date(summary.summary.captured_at).toLocaleString("en-GB")}).`
                  : "No recorded portfolio snapshot is available."}
                {" "}Recorded values are stale; current account and kill-switch state are unavailable.
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          <MetricCard label="EQUITY" value={money(s?.equity)} sub={portfolioLabel || "account value"}
            color="#17191E" icon={<Wallet size={14} />} />
          <MetricCard label="CASH" value={money(s?.cash)} sub={portfolioLabel || "available cash"}
            color={BLUE} icon={<Wallet size={14} />} />
          <MetricCard label="DAY P&L" value={s ? `${money(s.day_pnl)} (${signedPct(s.day_pnl_pct)})` : "—"} sub={portfolioLabel || "today"}
            color={pnlColor(s?.day_pnl)} icon={pnlIcon(s?.day_pnl)} />
          <MetricCard label="TOTAL P&L" value={s ? `${money(s.total_pnl)} (${signedPct(s.total_return_pct)})` : "—"} sub={portfolioLabel || `baseline ${money(s?.baseline_equity)}`}
            color={pnlColor(s?.total_pnl)} icon={pnlIcon(s?.total_pnl)} />
          <MetricCard label="EXPOSURE" value={pct(s?.gross_exposure_pct)} sub={portfolioLabel || `${s?.position_count ?? "Unknown"} positions · ${money(s?.market_value)}`}
            color={isNumber(s?.gross_exposure_pct) ? s.gross_exposure_pct > 90 ? AMBER : GREEN : "#6E7075"} icon={<BarChart3 size={14} />} />
          <MetricCard label="REJECTED" value={summary ? String(summary.ledger.rejected) : "—"} sub={summary ? `${summary.ledger.decisions} decisions · ${summary.ledger.filled} fills` : portfolioLabel}
            color={summary ? summary.ledger.rejected > 0 ? AMBER : GREEN : "#6E7075"} icon={<XCircle size={14} />} />
        </div>

        <section className="card min-w-0 px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <Activity size={14} style={{ color: GREEN }} />
              <span className="orb text-xs font-bold tracking-widest" style={{ color: "#17191E" }}>EQUITY CURVE</span>
            </div>
            <span className="text-xs" style={{ color: "#6E7075" }}>
              {curveResult.status === "ready"
                ? `${curve.length} snapshot${curve.length === 1 ? "" : "s"} · baseline ${money(s?.baseline_equity)}`
                : curveResult.status === "checking" ? "Checking snapshots…" : "Snapshots unavailable"}
            </span>
          </div>
          <div style={{ height: 280 }}>
            {curveResult.status !== "ready" || curve.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-center" role="status" style={{ color: "#6E7075" }}>
                {curveResult.status === "checking" ? "Checking equity curve…"
                  : curveResult.status === "unavailable" ? "Equity curve unavailable. Refresh to retry."
                    : "No recorded snapshots available. This view does not create snapshots."}
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={curve} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="rgba(23,25,30,0.05)" vertical={false} />
                  <XAxis dataKey="captured_at" tickFormatter={chartLabel}
                    tick={{ fill: "#6E7075", fontSize: 12 }} axisLine={false} tickLine={false} minTickGap={32} />
                  <YAxis domain={yDomain} tickFormatter={(v: number) => `$${(v / 1000).toFixed(1)}k`}
                    tick={{ fill: "#6E7075", fontSize: 12 }} axisLine={false} tickLine={false} width={54} />
                  <Tooltip content={<ChartTooltip />} />
                  {isNumber(s?.baseline_equity) && (
                    <ReferenceLine y={s.baseline_equity} stroke="rgba(138,100,48,0.45)" strokeDasharray="4 4" />
                  )}
                  <Line type="monotone" dataKey="equity" stroke={GREEN} strokeWidth={2} dot={false}
                    activeDot={{ r: 4, fill: GREEN }} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
          <section className="card min-w-0 px-4 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <span className="orb text-xs font-bold tracking-widest" style={{ color: "#17191E" }}>OPEN POSITIONS</span>
              <span className="text-xs" style={{ color: "#6E7075" }}>{positions ? `${positions.length}${summary?.stale ? " recorded" : ""}` : "Unknown"}</span>
            </div>
            {!positions || positions.length === 0 ? (
              <div className="text-xs py-8 text-center" role="status" style={{ color: "#6E7075" }}>
                {portfolio.status === "checking" ? "Checking positions…"
                  : !positions ? "Positions unavailable — no verified position data."
                    : summary?.stale ? "No positions in the recorded snapshot; current positions unknown."
                      : "Flat — no open positions."}
              </div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr style={{ color: "#6E7075" }}>
                    <th className="text-left font-normal pb-2">TICKER</th>
                    <th className="text-right font-normal pb-2">QTY</th>
                    <th className="text-right font-normal pb-2">VALUE</th>
                    <th className="text-right font-normal pb-2">WEIGHT</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p) => (
                    <tr key={p.ticker} style={{ borderTop: "1px solid rgba(23,25,30,0.04)" }}>
                      <td className="py-2" style={{ color: GREEN }}>{p.ticker}</td>
                      <td className="py-2 text-right" style={{ color: "#3C3E44" }}>{p.quantity.toLocaleString()}</td>
                      <td className="py-2 text-right" style={{ color: "#3C3E44" }}>{money(p.market_value)}</td>
                      <td className="py-2 text-right" style={{ color: p.allocation_pct > 25 ? AMBER : "#3C3E44" }}>
                        {p.allocation_pct.toFixed(2)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
            {summary && (
              <div className="mt-4 pt-3 grid grid-cols-2 gap-2 sm:grid-cols-4" style={{ borderTop: "1px solid rgba(23,25,30,0.05)" }}>
                {[
                  ["APPROVED", summary.ledger.approved, GREEN],
                  ["REJECTED", summary.ledger.rejected, AMBER],
                  ["FILLED", summary.ledger.filled, BLUE],
                  ["FAILED", summary.ledger.failed, RED],
                ].map(([label, value, color]) => (
                  <div key={String(label)}>
                    <div className="text-xs" style={{ color: "#6E7075" }}>{label}</div>
                    <div className="orb text-sm font-bold" style={{ color: String(color) }}>{String(value)}</div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card min-w-0 px-4 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <XCircle size={14} style={{ color: AMBER }} />
                <span className="orb text-xs font-bold tracking-widest" style={{ color: "#17191E" }}>REJECTED ORDERS</span>
              </div>
              <span className="text-xs" style={{ color: "#6E7075" }}>
                {rejectedResult.status === "ready" ? `latest ${rejections.length}`
                  : rejectedResult.status === "checking" ? "Checking…" : "Unavailable"}
              </span>
            </div>
            {rejectedResult.status !== "ready" || rejections.length === 0 ? (
              <div className="text-xs py-8 text-center" role="status" style={{ color: "#6E7075" }}>
                {rejectedResult.status === "checking" ? "Checking rejected orders…"
                  : rejectedResult.status === "unavailable" ? "Rejected orders unavailable. Refresh to retry."
                    : "No rejections recorded. Blocked orders appear here with their reason codes."}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr style={{ color: "#6E7075" }}>
                      <th className="text-left font-normal pb-2">TIME</th>
                      <th className="text-left font-normal pb-2">ORDER</th>
                      <th className="text-right font-normal pb-2">NOTIONAL</th>
                      <th className="text-left font-normal pb-2 pl-3">REASONS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rejections.map((r) => (
                      <tr key={r.decision_id} style={{ borderTop: "1px solid rgba(23,25,30,0.04)" }}>
                        <td className="py-2" style={{ color: "#6E7075" }}>{clock(r.event_time)}</td>
                        <td className="py-2" style={{ color: "#3C3E44" }}>
                          <span style={{ color: r.side === "BUY" ? GREEN : RED }}>{r.side}</span>{" "}
                          {r.ticker} × {r.quantity}
                        </td>
                        <td className="py-2 text-right" style={{ color: "#3C3E44" }}>{money(r.notional)}</td>
                        <td className="py-2 pl-3">
                          <div className="flex flex-wrap gap-1">
                            {r.reason_codes.map((code) => (
                              <span key={code} className="px-1.5 py-0.5 rounded"
                                style={{ fontSize: 12, color: AMBER, background: `${AMBER}14`, border: `1px solid ${AMBER}33` }}>
                                {code}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        {killActive && summary && (
          <div className="card px-4 py-3" style={{ borderColor: `${RED}44`, background: `${RED}0a` }}>
            <div className="text-xs" style={{ color: RED }}>
              KILL SWITCH ACTIVE — buys are blocked. Sells remain subject to pending-order and held-position guards.
            </div>
            <div className="text-xs mt-1" style={{ color: "#3C3E44" }}>
              {summary.kill_switch.reason || "no reason recorded"} · set by {summary.kill_switch.actor || "unknown"}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
