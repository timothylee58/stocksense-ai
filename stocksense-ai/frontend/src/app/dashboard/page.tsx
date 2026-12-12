"use client";

import React, { useState, useEffect, useRef } from "react";
import {
  Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, ComposedChart, Line,
} from "recharts";
import { motion, useReducedMotion } from "framer-motion";
import { TrendingUp, TrendingDown, AlertTriangle, ChevronRight, RefreshCw } from "lucide-react";
import Link from "next/link";
import { PredictionResponse, StockInfo } from "@/types/stock";
import StockBriefingPanel from "@/components/StockBriefingPanel";
import AgentOpsPanel from "@/components/AgentOpsPanel";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

// ── Mercury palette ──────────────────────────────────────────────────────────
const C = {
  bg: "#F6F4EF",
  panel: "#FFFFFF",
  panelAlt: "#FBFAF6",
  line: "#E6E2D9",
  lineStrong: "#D8D3C8",
  ink: "#17191E",
  inkSoft: "#3C3E44",
  muted: "#6E7075",
  faint: "#6B665F",
  accent: "#1F5E46",
  accentSoft: "#E9F1EC",
  danger: "#A33A31",
  dangerSoft: "#F9EBE8",
  warn: "#8A6430",
  warnSoft: "#F7EFE1",
  info: "#4251A8",
  infoSoft: "#ECEEF9",
  plum: "#6B5CA5",
  track: "#EFEDE7",
};

// ── Stock universe (mirrors backend) ─────────────────────────────────────────
const STOCKS: StockInfo[] = [
  { ticker: "AAPL",  name: "Apple",         sector: "Technology" },
  { ticker: "NVDA",  name: "NVIDIA",        sector: "Technology" },
  { ticker: "MSFT",  name: "Microsoft",     sector: "Technology" },
  { ticker: "AMZN",  name: "Amazon",        sector: "Consumer" },
  { ticker: "GOOGL", name: "Alphabet",      sector: "Communication" },
  { ticker: "META",  name: "Meta",          sector: "Communication" },
  { ticker: "TSLA",  name: "Tesla",         sector: "Automotive" },
  { ticker: "BRK-B", name: "Berkshire",     sector: "Financials" },
  { ticker: "LLY",   name: "Eli Lilly",     sector: "Healthcare" },
  { ticker: "JPM",   name: "JPMorgan",      sector: "Financials" },
  { ticker: "V",     name: "Visa",          sector: "Financials" },
  { ticker: "WMT",   name: "Walmart",       sector: "Retail" },
  { ticker: "XOM",   name: "ExxonMobil",    sector: "Energy" },
  { ticker: "NFLX",  name: "Netflix",       sector: "Media" },
  { ticker: "AMD",   name: "AMD",           sector: "Technology" },
];

// ── Color helpers ─────────────────────────────────────────────────────────────
const SIG_COLOR: Record<string, string> = {
  BUY: C.accent, SELL: C.danger, HOLD: C.warn,
};
const TREND_COLOR: Record<string, string> = {
  BULLISH: C.accent, BEARISH: C.danger, SIDEWAYS: C.warn,
};
const ACTION_COLOR: Record<string, string> = {
  BUY_NOW: C.accent, WAIT_FOR_DIP: C.info, HOLD: C.warn,
  SELL_NOW: C.danger, AVOID: C.danger,
};
const RISK_COLOR: Record<string, string> = {
  LOW: C.accent, MEDIUM: C.warn, HIGH: C.danger,
};

function pct(v: number) { return (v >= 0 ? "+" : "") + v.toFixed(2) + "%"; }
function $$(v: number | null | undefined) { return v != null ? "$" + v.toFixed(2) : "—"; }
function score10Color(s: number) {
  if (s >= 7) return C.accent;
  if (s >= 5) return C.warn;
  return C.danger;
}

// ── Mini sparkline (SVG path) ─────────────────────────────────────────────────
function Spark({ values, color }: { values: number[]; color: string }) {
  if (values.length < 2) return null;
  const W = 80, H = 28;
  const min = Math.min(...values), max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * W;
    const y = H - ((v - min) / range) * H;
    return `${x},${y}`;
  });
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={1.4} strokeLinecap="round" />
    </svg>
  );
}

// ── Timing score gauge ────────────────────────────────────────────────────────
function TimingGauge({ score }: { score: number }) {
  const col = score10Color(score);
  const pct = (score / 10) * 100;
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative h-28 w-28">
        <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90">
          <circle cx="50" cy="50" r="42" fill="none" stroke={C.track} strokeWidth="8" />
          <circle
            cx="50" cy="50" r="42"
            fill="none"
            stroke={col}
            strokeWidth="8"
            strokeDasharray={`${2 * Math.PI * 42 * pct / 100} ${2 * Math.PI * 42 * (1 - pct / 100)}`}
            strokeLinecap="round"
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="serif text-[26px] font-semibold leading-none" style={{ color: C.ink }}>
            {score.toFixed(1)}
          </span>
          <span className="mono text-[12px]" style={{ color: C.faint }}>/10</span>
        </div>
      </div>
      <span className="mono text-[12px] uppercase tracking-[0.16em]" style={{ color: C.faint }}>
        Timing score
      </span>
    </div>
  );
}

function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`max-w-full rounded ${className ?? ""}`}
      style={{ background: "rgba(23,25,30,0.06)" }}
    />
  );
}

// ── Stock grid card ───────────────────────────────────────────────────────────
function StockCard({
  stock, selected, price, signal, changePct, spark, loading, coverageLabel, onClick,
}: {
  stock: StockInfo; selected: boolean; price: number | null;
  signal: string | null; changePct: number | null; spark: number[];
  loading: boolean; coverageLabel: string; onClick: () => void;
}) {
  const col = signal ? (SIG_COLOR[signal] ?? C.ink) : C.muted;
  return (
    <button
      onClick={onClick}
      aria-pressed={selected}
      className="flex min-h-11 min-w-[170px] max-w-full flex-col gap-1 rounded-xl p-3.5 text-left text-[12px] transition-colors motion-reduce:transition-none"
      style={{
        background: selected ? C.accentSoft : C.panel,
        border: `1px solid ${selected ? C.accent : C.line}`,
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="serif text-[16px] font-semibold" style={{ color: selected ? C.accent : C.ink }}>
          {stock.ticker}
        </span>
        {signal && (
          <span
            className="mono rounded-full px-1.5 py-0.5 text-[12px] uppercase tracking-[0.08em]"
            style={{ background: `${col}14`, color: col, border: `1px solid ${col}2E` }}
          >
            {signal}
          </span>
        )}
      </div>
      <span className="truncate text-[12px]" style={{ color: C.faint, maxWidth: 104 }}>
        {stock.name}
      </span>
      <div className="mt-1 flex items-end justify-between gap-1">
        <span className="mono text-[13px] font-bold" style={{ color: C.ink }}>
          {loading ? "…" : price != null ? "$" + price.toFixed(0) : "—"}
        </span>
        {changePct != null && (
          <span className="mono text-[12px] font-bold" style={{ color: changePct >= 0 ? C.accent : C.danger }}>
            {pct(changePct)}
          </span>
        )}
      </div>
      <span className="text-xs" style={{ color: C.muted }}>{coverageLabel}</span>
      <div className="mt-1">
        <Spark values={spark} color={changePct != null && changePct >= 0 ? C.accent : C.danger} />
      </div>
    </button>
  );
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseWatchlist(body: unknown): string[] {
  const items = body !== null && typeof body === "object" && "watchlist" in body ? body.watchlist : null;
  if (!isStringList(items)) throw new Error("Invalid watchlist response");
  return items;
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
export default function Dashboard() {
  const reduceMotion = useReducedMotion();
  const [activeTicker, setActiveTicker] = useState("AAPL");
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [data, setData] = useState<PredictionResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quote, setQuote] = useState<{ price: number | null; checkedAt: number; status: "delayed" | "unavailable" } | null>(null);
  const [now, setNow] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [coverage, setCoverage] = useState<{ supported_tickers: string[]; available_tickers: string[] } | null>(null);
  const [coverageRevision, setCoverageRevision] = useState<number | null>(null);
  const coverageChecked = coverageRevision === refresh;
  const [watchlist, setWatchlist] = useState<string[] | null>(null);
  const [watchError, setWatchError] = useState<string | null>(null);
  const [watchBusy, setWatchBusy] = useState(false);
  const [cardData, setCardData] = useState<Record<string, PredictionResponse>>({});
  const wsRef = useRef<WebSocket | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const coverageRequestRef = useRef<AbortController | null>(null);
  const refreshRef = useRef(0);
  const selectionRef = useRef({ ticker: activeTicker, revision: 0 });
  const watchRequestRef = useRef<AbortController | null>(null);
  const watchlistRef = useRef<string[] | null>(null);

  useEffect(() => {
    if (refresh !== refreshRef.current) return;
    const controller = new AbortController();
    coverageRequestRef.current = controller;
    fetch(`${API_URL}/api/predict/coverage`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error("Coverage unavailable");
        const body = await res.json();
        const forecast = body?.pipelines?.forecast;
        if (!isStringList(forecast?.supported_tickers) || !isStringList(forecast?.available_tickers)) {
          throw new Error("Coverage unavailable");
        }
        return { supported_tickers: forecast.supported_tickers, available_tickers: forecast.available_tickers };
      })
      .catch(() => null)
      .then((forecast) => {
        if (controller.signal.aborted || coverageRequestRef.current !== controller || refreshRef.current !== refresh) return;
        setCoverage(forecast);
        setCoverageRevision(refresh);
      });
    return () => {
      controller.abort();
      if (coverageRequestRef.current === controller) coverageRequestRef.current = null;
    };
  }, [refresh]);

  const loadWatchlist = React.useCallback(async () => {
    if (watchRequestRef.current) return;
    const controller = new AbortController();
    watchRequestRef.current = controller;
    watchlistRef.current = null;
    setWatchlist(null);
    setWatchBusy(true);
    setWatchError(null);
    try {
      const res = await fetch(`${API_URL}/api/watchlist`, { signal: controller.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`Watchlist unavailable (HTTP ${res.status})`);
      const items = parseWatchlist(await res.json());
      if (controller.signal.aborted || watchRequestRef.current !== controller) return;
      watchlistRef.current = items;
      setWatchlist(items);
    } catch (e) {
      if (!controller.signal.aborted && watchRequestRef.current === controller) {
        setWatchError(e instanceof Error ? e.message : "Watchlist unavailable");
      }
    } finally {
      if (!controller.signal.aborted && watchRequestRef.current === controller) {
        watchRequestRef.current = null;
        setWatchBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadWatchlist();
    return () => {
      watchRequestRef.current?.abort();
      watchRequestRef.current = null;
      watchlistRef.current = null;
    };
  }, [loadWatchlist]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!coverageChecked || refresh !== refreshRef.current
      || activeTicker !== selectionRef.current.ticker || selectionRevision !== selectionRef.current.revision) return;
    const ticker = activeTicker;
    const controller = new AbortController();
    requestRef.current = controller;
    setData(null);
    setQuote(null);
    setError(null);
    setLoading(true);
    setCardData((cards) => {
      const next = { ...cards };
      delete next[ticker];
      return next;
    });
    let socket: WebSocket | null = null;
    const load = async () => {
      try {
        if (coverage && !coverage.supported_tickers.includes(ticker)) {
          throw new Error(`Trained forecast coverage is not supported for ${ticker}.`);
        }
        if (coverage && !coverage.available_tickers.includes(ticker)) {
          throw new Error(`The trained forecast bundle for ${ticker} is unavailable.`);
        }
        const res = await fetch(`${API_URL}/api/predict/${ticker}`, { signal: controller.signal });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          const detail = body?.detail;
          throw new Error(typeof detail === "string" ? detail : detail?.message ?? `HTTP ${res.status}`);
        }
        const result: PredictionResponse = await res.json();
        if (controller.signal.aborted || requestRef.current !== controller) return;
        if (result.ticker !== ticker) throw new Error("Prediction ticker did not match the selected instrument.");
        setData(result);
        setCardData((cards) => ({ ...cards, [ticker]: result }));
        const wsUrl = API_URL.replace(/^http/, "ws").replace(/\/$/, "");
        socket = new WebSocket(`${wsUrl}/api/ws/ticker/${ticker}`);
        wsRef.current = socket;
        socket.onmessage = (event) => {
          if (controller.signal.aborted || requestRef.current !== controller || wsRef.current !== socket) return;
          let message;
          try { message = JSON.parse(event.data); } catch { return; }
          const checkedAt = typeof message.ts === "string" ? Date.parse(message.ts) : NaN;
          const receivedAt = Date.now();
          if (message.ticker !== ticker || message.source !== "yfinance" || message.frequency !== "daily"
            || !Number.isFinite(checkedAt) || checkedAt > receivedAt + 60_000 || receivedAt - checkedAt > 360_000) return;
          if (message.status === "unavailable") {
            setQuote({ price: null, checkedAt, status: "unavailable" });
          } else if (message.status === "delayed" && typeof message.price === "number"
            && Number.isFinite(message.price) && message.price > 0) {
            setQuote({ price: message.price, checkedAt, status: "delayed" });
          }
          setNow(receivedAt);
        };
        const unavailable = () => {
          if (!controller.signal.aborted && requestRef.current === controller && wsRef.current === socket) {
            setQuote({ price: null, checkedAt: Date.now(), status: "unavailable" });
          }
        };
        socket.onerror = unavailable;
        socket.onclose = unavailable;
      } catch (e) {
        if (!controller.signal.aborted && requestRef.current === controller) {
          setError(e instanceof Error ? e.message : "Prediction unavailable");
        }
      } finally {
        if (!controller.signal.aborted && requestRef.current === controller) setLoading(false);
      }
    };
    void load();
    return () => {
      controller.abort();
      socket?.close();
      if (requestRef.current === controller) requestRef.current = null;
      if (wsRef.current === socket) wsRef.current = null;
    };
  }, [activeTicker, selectionRevision, refresh, coverage, coverageChecked]);

  const handleSelectTicker = (ticker: string) => {
    if (ticker === selectionRef.current.ticker) return;
    selectionRef.current = { ticker, revision: selectionRef.current.revision + 1 };
    requestRef.current?.abort();
    requestRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    setData(null);
    setQuote(null);
    setError(null);
    setLoading(true);
    setActiveTicker(ticker);
    setSelectionRevision(selectionRef.current.revision);
  };

  const handleRefresh = () => {
    refreshRef.current += 1;
    coverageRequestRef.current?.abort();
    coverageRequestRef.current = null;
    requestRef.current?.abort();
    requestRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    setData(null);
    setQuote(null);
    setError(null);
    setLoading(true);
    setCardData({});
    setCoverage(null);
    setCoverageRevision(null);
    setRefresh(refreshRef.current);
  };

  const toggleWatchlist = async (ticker: string) => {
    const items = watchlistRef.current;
    if (watchRequestRef.current || items === null) return;
    const controller = new AbortController();
    watchRequestRef.current = controller;
    setWatchBusy(true);
    setWatchError(null);
    const removing = items.includes(ticker);
    try {
      const res = await fetch(`${API_URL}/api/watchlist/${ticker}`, {
        method: removing ? "DELETE" : "POST", signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Watchlist update unavailable (HTTP ${res.status})`);
      const updated = parseWatchlist(await res.json());
      if (controller.signal.aborted || watchRequestRef.current !== controller) return;
      watchlistRef.current = updated;
      setWatchlist(updated);
    } catch (e) {
      if (!controller.signal.aborted && watchRequestRef.current === controller) {
        // A failed response cannot establish whether the server applied the write.
        watchlistRef.current = null;
        setWatchlist(null);
        setWatchError(`${e instanceof Error ? e.message : "Watchlist update unavailable"}. Reload watchlist before another change.`);
      }
    } finally {
      if (!controller.signal.aborted && watchRequestRef.current === controller) {
        watchRequestRef.current = null;
        setWatchBusy(false);
      }
    }
  };

  // ── Build combined chart data (history + forecast) ──
  const chartData = React.useMemo(() => {
    if (!data) return [];
    const hist = data.chart_data.map((d) => ({
      time: d.time, price: d.price, forecast: null as number | null,
      lower: null as number | null, upper: null as number | null,
    }));
    const lastPrice = hist[hist.length - 1]?.price ?? 0;
    const fore = data.forecast_data.map((d) => ({
      time: d.date, price: null as number | null,
      forecast: d.price, lower: d.lower, upper: d.upper,
    }));
    // Bridge: duplicate last historical point as first forecast point
    if (fore.length && hist.length) {
      fore.unshift({ time: hist[hist.length - 1].time, price: null, forecast: lastPrice, lower: lastPrice, upper: lastPrice });
    }
    return [...hist, ...fore];
  }, [data]);

  // ── Indicator helpers ──
  const staleQuote = quote != null && now - quote.checkedAt > 360_000;
  const displayPrice = quote?.status === "delayed" && !staleQuote ? quote.price : data?.current_price ?? null;
  const priceLabel = quote?.status === "delayed" && !staleQuote ? "Delayed daily close" : "Historical close";
  const priceSource = quote?.status === "delayed" && !staleQuote
    ? `Yahoo Finance · checked ${new Date(quote.checkedAt).toLocaleTimeString()}`
    : `Yahoo Finance · ${data?.chart_data.at(-1)?.time ?? "date unavailable"}${quote ? staleQuote ? " · quote stale" : " · quote unavailable" : ""}`;
  const timing = data?.timing;

  return (
    <div className="min-h-screen" style={{ background: C.bg, color: C.ink }}>
      {/* ── Nav ──────────────────────────────────────────────────────────── */}
      <nav
        className="sticky top-0 z-40 flex min-w-0 flex-wrap items-center justify-between gap-3 px-5 py-3.5 md:px-8"
        style={{ background: "rgba(246,244,239,0.90)", backdropFilter: "blur(16px)", borderBottom: `1px solid ${C.line}` }}
      >
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <Link href="/" className="flex min-h-11 min-w-0 max-w-full items-center gap-2 text-[12px]">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: C.accent }} />
            <span className="serif text-[15px] font-semibold">StockSense</span>
            <span className="mono text-[12px] uppercase tracking-[0.2em]" style={{ color: C.faint }}>AI</span>
          </Link>
          <span className="mono hidden text-[12px] sm:inline" style={{ color: C.lineStrong }}>/</span>
          <span className="mono hidden text-[12px] uppercase tracking-[0.12em] sm:inline" style={{ color: C.muted }}>Dashboard</span>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            <Link href="/dashboard/sentiment" className="pill min-h-11 min-w-0 max-w-full text-[12px] transition-colors hover:border-[#D8D3C8] motion-reduce:transition-none">
              Sentiment
            </Link>
            <Link href="/dashboard/anomalies" className="pill min-h-11 min-w-0 max-w-full text-[12px] transition-colors hover:border-[#D8D3C8] motion-reduce:transition-none">
              Anomalies
            </Link>
            <Link
              href="/dashboard/bursa"
              className="pill min-h-11 min-w-0 max-w-full text-[12px]"
              style={{ color: C.warn, background: C.warnSoft, borderColor: "#E7D9BE" }}
            >
              Bursa &amp; Sens
            </Link>
            <Link
              href="/dashboard/ops"
              className="pill min-h-11 min-w-0 max-w-full text-[12px]"
              style={{ color: C.accent, background: C.accentSoft, borderColor: "#CFE0D5" }}
            >
              Ops
            </Link>
          </div>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2.5">
          <button
            onClick={handleRefresh}
            disabled={loading}
            className="mono flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-full border px-4 py-1.5 text-[12px] uppercase tracking-[0.1em] transition-colors hover:bg-white motion-reduce:transition-none"
            style={{ borderColor: C.lineStrong, color: C.inkSoft, background: C.panel }}
          >
            <RefreshCw size={11} /> Refresh
          </button>
        </div>
      </nav>

      <div className="mx-auto min-w-0 max-w-[1500px] space-y-5 p-5 md:p-7">

        {/* ── Intro + stock grid ───────────────────────────────────────────── */}
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.18 }}
        >
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="eyebrow mb-2">Research workspace · paper-only execution</div>
              <h1 className="serif text-[28px] font-semibold leading-none md:text-[32px]">Market overview</h1>
            </div>
            <span className="mono text-[12px] uppercase tracking-[0.12em]" style={{ color: C.faint }}>
              {STOCKS.length} instruments
            </span>
          </div>
          <div className="no-scrollbar flex gap-2.5 overflow-x-auto pb-2">
            {STOCKS.map((s) => {
              const cd = cardData[s.ticker];
              return (
                <StockCard
                  key={s.ticker}
                  stock={s}
                  selected={s.ticker === activeTicker}
                  price={s.ticker === activeTicker ? displayPrice : cd?.current_price ?? null}
                  signal={cd?.signal ?? null}
                  changePct={cd?.price_change_pct ?? null}
                  spark={cd?.chart_data.slice(-20).map((x) => x.price) ?? []}
                  coverageLabel={!coverage ? "Coverage unknown" : !coverage.supported_tickers.includes(s.ticker) ? "Forecast unsupported" : !coverage.available_tickers.includes(s.ticker) ? "Bundle unavailable" : cd ? "Recorded close" : "Forecast available"}
                  loading={s.ticker === activeTicker && loading && !cd}
                  onClick={() => handleSelectTicker(s.ticker)}
                />
              );
            })}
          </div>
        </motion.div>

        {error && (
          <div className="flex min-w-0 items-center gap-3 rounded-xl px-4 py-3 text-[16px] leading-relaxed"
            style={{ background: C.dangerSoft, border: `1px solid #EBD2CD`, color: C.danger }}>
            <AlertTriangle size={15} className="shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {coverageChecked && !coverage && <p role="status" className="break-words text-[16px] leading-relaxed" style={{ color: C.warn }}>Model coverage unavailable; each prediction is checked by the server.</p>}
        {watchError && <p role="status" className="break-words text-[16px] leading-relaxed" style={{ color: C.warn }}>{watchError}</p>}
        {watchError && watchlist === null && (
          <button type="button" onClick={() => void loadWatchlist()} disabled={watchBusy} className="pill">
            Retry watchlist
          </button>
        )}

        {/* ── Hero metrics ─────────────────────────────────────────────────── */}
        {data && (
          <>
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.18 }}
              className="flex flex-wrap items-center gap-3"
            >
              <div className="flex flex-wrap items-baseline gap-3">
                <span className="serif text-[32px] font-semibold leading-none">{data.ticker}</span>
                {data.name && data.name.toUpperCase() !== data.ticker && (
                  <span className="min-w-0 break-words text-[16px]" style={{ color: C.muted }}>{data.name}</span>
                )}
                {data.sector && data.sector.toUpperCase() !== "UNKNOWN" && (
                  <span className="pill">{data.sector}</span>
                )}
              </div>
              <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
                <span
                  className="pill"
                  style={{
                    color: TREND_COLOR[data.trend],
                    background: `${TREND_COLOR[data.trend]}0F`,
                    borderColor: `${TREND_COLOR[data.trend]}30`,
                  }}
                >
                  {data.trend === "BULLISH" ? "▲" : data.trend === "BEARISH" ? "▼" : "→"} {data.trend}
                </span>
                <button
                  onClick={() => toggleWatchlist(data.ticker)}
                  disabled={watchBusy || watchlist === null}
                  aria-pressed={watchlist?.includes(data.ticker)}
                  className="mono min-h-11 min-w-0 max-w-full rounded-full border px-3.5 py-1.5 text-[12px] uppercase tracking-[0.08em] transition-colors hover:bg-white motion-reduce:transition-none"
                  style={{
                    color: watchlist?.includes(data.ticker) ? C.accent : C.muted,
                    borderColor: watchlist?.includes(data.ticker) ? C.accent : C.line,
                    background: watchlist?.includes(data.ticker) ? C.accentSoft : C.panel,
                  }}
                >
                  {watchlist === null ? watchError ? "Watchlist unavailable" : "Loading watchlist" : watchlist.includes(data.ticker) ? "★ Watching" : "☆ Watch"}
                </button>
              </div>
            </motion.div>

            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.18 }}
              className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6"
            >
              {[
                { label: priceLabel, value: $$(displayPrice), sub: priceSource, color: C.ink },
                { label: "7d target", value: $$(data.price_target_7d), sub: pct(data.price_change_pct), subColor: data.price_change_pct >= 0 ? C.accent : C.danger, color: C.ink },
                { label: "14d target", value: $$(data.price_target_14d), color: C.ink },
                { label: "30d target", value: $$(data.price_target_30d), color: C.ink },
                { label: "Signal", value: data.signal, color: SIG_COLOR[data.signal] },
                { label: "Confidence", value: (data.confidence * 100).toFixed(1) + "%", color: C.ink },
              ].map(({ label, value, sub, subColor, color }) => (
                <div key={label} className="metric-card min-w-0 p-4">
                  <div className="mono mb-2 break-words text-[12px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>
                    {label}
                  </div>
                  <div className="mono break-words text-[18px] font-bold leading-none" style={{ color, fontVariantNumeric: "tabular-nums" }}>
                    {value}
                  </div>
                  {sub && <div className="mono mt-1.5 break-words text-[12px] leading-relaxed" style={{ color: subColor ?? C.muted }}>{sub}</div>}
                </div>
              ))}
            </motion.div>

            {/* ── Main layout: chart + side panels ─────────────────────────── */}
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">

              {/* Chart (2/3 width) */}
              <motion.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: reduceMotion ? 0 : 0.18 }}
                className="card flex min-w-0 flex-col p-5 xl:col-span-2"
              >
                <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <h3 className="serif text-[17px] font-semibold">Price &amp; 30-day forecast</h3>
                    <p className="mt-1 text-[16px] leading-relaxed" style={{ color: C.muted }}>
                      Historical closes · LSTM forecast · illustrative range, not a calibrated confidence interval
                    </p>
                  </div>
                  <div className="mono flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-[12px] uppercase tracking-[0.08em]" style={{ color: C.muted }}>
                    <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4" style={{ background: C.accent }} /> Actual</span>
                    <span className="flex items-center gap-1.5"><span className="inline-block w-4 border-t border-dashed" style={{ borderColor: C.info }} /> Forecast</span>
                    <span className="flex items-center gap-1.5"><span className="inline-block h-2 w-4 rounded-sm" style={{ background: C.infoSoft, border: `1px solid ${C.line}` }} /> Illustrative range</span>
                  </div>
                </div>

                <div className="min-w-0" style={{ height: 380 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart data={chartData} margin={{ left: 0, right: 0 }}>
                      <defs>
                        <linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor={C.accent} stopOpacity={0.16} />
                          <stop offset="95%" stopColor={C.accent} stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="2 4" stroke={C.track} vertical={false} />
                      <XAxis dataKey="time" stroke={C.faint} fontSize={12} tickLine={false} axisLine={false}
                        interval="preserveStartEnd" minTickGap={16}
                        tick={{ fontFamily: "var(--font-space-mono)" }} />
                      <YAxis stroke={C.faint} fontSize={12} tickLine={false} axisLine={false}
                        domain={["auto", "auto"]} tickFormatter={(v) => "$" + v.toFixed(0)}
                        tick={{ fontFamily: "var(--font-space-mono)" }} width={55} />
                      <Tooltip
                        isAnimationActive={false}
                        contentStyle={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 12, fontFamily: "var(--font-space-mono)", fontSize: 12, boxShadow: "0 12px 30px rgba(23,25,30,0.08)" }}
                        itemStyle={{ color: C.ink }}
                        labelStyle={{ color: C.faint, fontSize: 12 }}
                        formatter={(val, name) => {
                          const v = typeof val === "number" ? val.toFixed(2) : String(val ?? "");
                          if (name === "price")    return ["$" + v, "Price"];
                          if (name === "forecast") return ["$" + v, "Forecast"];
                          if (name === "upper")    return ["$" + v, "Upper range"];
                          if (name === "lower")    return ["$" + v, "Lower range"];
                          return [v, String(name ?? "")];
                        }}
                      />
                      <Area dataKey="upper" stroke="none" fill={C.info} fillOpacity={0.08} connectNulls isAnimationActive={false} />
                      <Area dataKey="lower" stroke="none" fill={C.panel} fillOpacity={1} connectNulls isAnimationActive={false} />
                      {/* Historical price */}
                      <Area dataKey="price" stroke={C.accent} strokeWidth={1.8}
                        fill="url(#areaGrad)" fillOpacity={1} dot={false} connectNulls isAnimationActive={false} />
                      {/* Forecast line */}
                      <Line dataKey="forecast" stroke={C.info} strokeWidth={1.8}
                        strokeDasharray="5 4" dot={false} connectNulls isAnimationActive={false} />
                      <ReferenceLine
                        x={data.chart_data[data.chart_data.length - 1]?.time}
                        stroke={C.lineStrong} strokeDasharray="3 3"
                        label={{ value: "LAST CLOSE", fill: C.faint, fontSize: 12, fontFamily: "var(--font-space-mono)" }}
                      />
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              </motion.div>

              {/* Right column: timing + technicals */}
              <div className="space-y-5">

                {/* Timing analysis */}
                {timing && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: reduceMotion ? 0 : 0.18 }}
                    className="card min-w-0 p-5"
                  >
                    <div className="eyebrow mb-4">Timing analysis</div>
                    <div className="flex min-w-0 flex-wrap items-start gap-5">
                      <TimingGauge score={timing.timing_score} />
                      <div className="min-w-0 flex-1 basis-36 space-y-3">
                        <div>
                          <div className="mono mb-1.5 text-[12px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>Action</div>
                          <span
                            className="mono inline-flex rounded-full border px-2.5 py-1 text-[12px] uppercase tracking-[0.06em]"
                            style={{
                              color: ACTION_COLOR[timing.action],
                              background: `${ACTION_COLOR[timing.action]}0F`,
                              borderColor: `${ACTION_COLOR[timing.action]}30`,
                            }}
                          >
                            {timing.action.replace(/_/g, " ")}
                          </span>
                        </div>
                        <div>
                          <div className="mono mb-1.5 text-[12px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>Risk</div>
                          <span
                            className="mono inline-flex rounded-full border px-2.5 py-1 text-[12px] uppercase tracking-[0.06em]"
                            style={{
                              color: RISK_COLOR[timing.risk_level],
                              background: `${RISK_COLOR[timing.risk_level]}0F`,
                              borderColor: `${RISK_COLOR[timing.risk_level]}30`,
                            }}
                          >
                            {timing.risk_level}
                          </span>
                        </div>
                        {timing.days_to_opportunity != null && (
                          <div className="mono text-[12px]" style={{ color: C.info }}>
                            ~{timing.days_to_opportunity}d to opportunity
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="mt-5 space-y-2">
                      {[
                        { label: "Buy zone", value: `${$$(timing.buy_zone_low)} – ${$$(timing.buy_zone_high)}`, color: C.accent, bg: C.accentSoft },
                        { label: "Stop loss", value: $$(timing.stop_loss), color: C.danger, bg: C.dangerSoft },
                      ].map(({ label, value, color, bg }) => (
                        <div key={label} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2"
                          style={{ background: bg, border: `1px solid ${C.line}` }}>
                          <span className="mono text-[12px] uppercase tracking-[0.14em]" style={{ color: C.muted }}>{label}</span>
                          <span className="mono min-w-0 break-words text-[12px] font-bold" style={{ color }}>{value}</span>
                        </div>
                      ))}
                    </div>

                    {timing.rationale.length > 0 && (
                      <div className="mt-5">
                        <div className="mono mb-2 text-[12px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>Signals</div>
                        <ul className="space-y-1.5">
                          {timing.rationale.map((r, i) => (
                            <li key={i} className="flex min-w-0 items-start gap-2 text-[16px] leading-relaxed" style={{ color: C.inkSoft }}>
                              <ChevronRight size={16} className="mt-1 shrink-0" style={{ color: C.accent }} />
                              <span className="min-w-0 break-words">{r}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </motion.div>
                )}

                {/* Technical indicators */}
                {data && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: reduceMotion ? 0 : 0.18 }}
                    className="card min-w-0 p-5"
                  >
                    <div className="eyebrow mb-4">Technical indicators</div>
                    <div className="space-y-3.5">
                      {[
                        {
                          label: "RSI (14)",
                          value: data.rsi?.toFixed(1) ?? "—",
                          status: data.rsi != null ? (data.rsi > 70 ? "Overbought" : data.rsi < 30 ? "Oversold" : "Neutral") : "—",
                          color: data.rsi != null ? (data.rsi > 70 ? C.danger : data.rsi < 30 ? C.accent : C.warn) : C.faint,
                          bar: data.rsi,
                          barMax: 100,
                        },
                        {
                          label: "MACD",
                          value: data.macd != null ? (data.macd >= 0 ? "+" : "") + data.macd.toFixed(2) : "—",
                          status: data.macd != null ? (data.macd > 0 ? "Bullish" : "Bearish") : "—",
                          color: data.macd != null ? (data.macd > 0 ? C.accent : C.danger) : C.faint,
                          bar: null,
                          barMax: 100,
                        },
                        {
                          label: "RSI-derived tone",
                          value: data.sentiment_score.toFixed(2),
                          status: data.sentiment_score > 0.6 ? "Bullish" : data.sentiment_score < 0.4 ? "Bearish" : "Neutral",
                          color: data.sentiment_score > 0.6 ? C.accent : data.sentiment_score < 0.4 ? C.danger : C.warn,
                          bar: data.sentiment_score * 100,
                          barMax: 100,
                        },
                        {
                          label: "BB upper",
                          value: data.bollinger_upper?.toFixed(2) ?? "—",
                          status: data.bollinger_upper == null ? "Unavailable" : data.current_price > data.bollinger_upper ? "Above band" : "Below band",
                          color: C.plum,
                          bar: null,
                          barMax: 100,
                        },
                        {
                          label: "BB lower",
                          value: data.bollinger_lower?.toFixed(2) ?? "—",
                          status: data.bollinger_lower == null ? "Unavailable" : data.current_price < data.bollinger_lower ? "Below band" : "Above band",
                          color: C.info,
                          bar: null,
                          barMax: 100,
                        },
                        {
                          label: "SMA 20",
                          value: data.sma_20?.toFixed(2) ?? "—",
                          status: data.sma_20 != null ? (data.current_price > data.sma_20 ? "Above" : "Below") : "—",
                          color: data.sma_20 != null ? (data.current_price > data.sma_20 ? C.accent : C.danger) : C.faint,
                          bar: null,
                          barMax: 100,
                        },
                      ].map(({ label, value, status, color, bar, barMax }) => (
                        <div key={label}>
                          <div className="mb-1.5 flex min-w-0 flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                              <span className="mono text-[12px]" style={{ color: C.inkSoft }}>{label}</span>
                              <span className="mono text-[12px] uppercase tracking-[0.06em]" style={{ color: C.faint }}>{status}</span>
                            </div>
                            <span className="mono min-w-0 break-words text-[12px] font-bold" style={{ color }}>{value}</span>
                          </div>
                          {bar != null && (
                            <div className="h-1 overflow-hidden rounded-full" style={{ background: C.track }}>
                              <div className="h-full rounded-full" style={{ width: `${Math.min(100, (bar / barMax) * 100)}%`, background: color }} />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </motion.div>
                )}
              </div>
            </div>

            {/* ── Price targets row ─────────────────────────────────────────── */}
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.18 }}
              className="grid grid-cols-1 gap-4 md:grid-cols-3"
            >
              {[
                { label: "7-day price target", value: data.price_target_7d, current: data.current_price, col: C.accent },
                { label: "14-day price target", value: data.price_target_14d, current: data.current_price, col: C.info },
                { label: "30-day price target", value: data.price_target_30d, current: data.current_price, col: C.plum },
              ].map(({ label, value, current, col }) => {
                const change = ((value - current) / current) * 100;
                const isUp = change >= 0;
                return (
                  <div key={label} className="card flex min-w-0 flex-wrap items-center justify-between gap-3 p-5">
                    <div className="min-w-0 break-words">
                      <div className="mono mb-2 text-[12px] uppercase tracking-[0.14em]" style={{ color: C.faint }}>{label}</div>
                      <div className="mono text-[24px] font-bold leading-none" style={{ color: C.ink }}>{$$(value)}</div>
                      <div className="mono mt-2 flex items-center gap-1 text-[12px]" style={{ color: isUp ? C.accent : C.danger }}>
                        {isUp ? <TrendingUp size={12} /> : <TrendingDown size={12} />}
                        {pct(change)} vs current
                      </div>
                    </div>
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full"
                      style={{ background: `${col}0D`, border: `1px solid ${C.line}` }}>
                      {isUp ? <TrendingUp size={18} style={{ color: col }} /> : <TrendingDown size={18} style={{ color: col }} />}
                    </div>
                  </div>
                );
              })}
            </motion.div>

            {/* ── AI Stock Briefing ────────────────────────────────────────── */}
            <StockBriefingPanel ticker={activeTicker} />
          </>
        )}

        <AgentOpsPanel />

        {loading && !data && (
          <div className="space-y-5 py-2">
            <div className="card min-w-0 p-5">
              <Skeleton className="mb-2 h-6 w-40" />
              <Skeleton className="mb-2 h-3 w-72" />
              <Skeleton className="h-3 w-56" />
            </div>

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={`metric-skeleton-${i}`} className="metric-card min-w-0 p-4">
                  <Skeleton className="mb-3 h-3 w-20" />
                  <Skeleton className="mb-2 h-7 w-16" />
                  <Skeleton className="h-3 w-12" />
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
              <div className="card min-w-0 p-5 xl:col-span-2">
                <Skeleton className="mb-2 h-5 w-56" />
                <Skeleton className="mb-5 h-3 w-80" />
                <Skeleton className="h-[380px] w-full" />
              </div>

              <div className="space-y-5">
                <div className="card min-w-0 p-5">
                  <Skeleton className="mb-4 h-4 w-40" />
                  <Skeleton className="mb-3 h-24 w-full" />
                  <Skeleton className="mb-2 h-3 w-full" />
                  <Skeleton className="mb-2 h-3 w-3/4" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
                <div className="card min-w-0 p-5">
                  <Skeleton className="mb-4 h-4 w-44" />
                  <Skeleton className="mb-2 h-3 w-full" />
                  <Skeleton className="mb-2 h-3 w-5/6" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={`target-skeleton-${i}`} className="card min-w-0 p-5">
                  <Skeleton className="mb-3 h-3 w-36" />
                  <Skeleton className="mb-2 h-8 w-28" />
                  <Skeleton className="h-3 w-24" />
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
