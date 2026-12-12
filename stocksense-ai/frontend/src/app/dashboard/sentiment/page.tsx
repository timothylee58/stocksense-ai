"use client";

import React, { useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { RefreshCw, ExternalLink, AlertTriangle } from "lucide-react";
import Link from "next/link";
import { useSentiment } from "@/hooks/useSentiment";

const TICKERS = ["NVDA", "AAPL", "MSFT", "AMZN", "GOOGL", "META", "TSLA", "MAYBANK.KL", "PBBANK.KL"];

function sentimentColor(score: number): string {
  if (score > 0.2) return "#1F5E46";
  if (score < -0.2) return "#A33A31";
  return "#8A6430";
}

function sentimentLabel(score: number): string {
  if (score > 0.2) return "Bullish";
  if (score < -0.2) return "Bearish";
  return "Neutral";
}

function SentimentGauge({ score }: { score: number }) {
  const reduceMotion = useReducedMotion();
  const col = sentimentColor(score);
  const pctVal = ((score + 1) / 2) * 100;
  const circumference = 2 * Math.PI * 42;
  return (
    <div className="flex flex-col items-center gap-3">
      <div className="relative w-32 h-32">
        <svg viewBox="0 0 100 100" className="w-full h-full -rotate-90" aria-hidden="true">
          <circle cx="50" cy="50" r="42" fill="none" stroke="rgba(23,25,30,0.06)" strokeWidth="10" />
          <motion.circle
            cx="50" cy="50" r="42"
            fill="none"
            stroke={col}
            strokeWidth="10"
            strokeLinecap="round"
            initial={{ strokeDashoffset: circumference }}
            animate={{ strokeDashoffset: circumference - (pctVal / 100) * circumference }}
            transition={{ duration: reduceMotion ? 0 : 0.2, ease: "easeOut" }}
            style={{ strokeDasharray: circumference, filter: `drop-shadow(0 0 8px ${col})` }}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="font-black text-2xl" style={{ color: col, fontFamily: "var(--font-display)" }}>
            {score >= 0 ? "+" : ""}{score.toFixed(2)}
          </span>
          <span className="mono text-xs mt-0.5" style={{ color: col, opacity: 0.7 }}>
            {sentimentLabel(score)}
          </span>
        </div>
      </div>
      <span className="mono text-xs tracking-widest" style={{ color: "#6E7075" }}>
        FINBERT SCORE
      </span>
    </div>
  );
}

function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={`rounded bg-[#EFEDE7] ${className ?? ""}`} />;
}

export default function SentimentPage() {
  const reduceMotion = useReducedMotion();
  const [ticker, setTicker] = useState("NVDA");
  const [hours, setHours] = useState(24);
  const { data, loading, error, refetch } = useSentiment(ticker, hours);
  const headlines = data?.top_headlines ?? [];

  return (
    <div className="min-h-screen" style={{ background: "#F6F4EF" }}>
      <nav className="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6"
        style={{ background: "rgba(246,244,239,0.92)", backdropFilter: "blur(14px)", borderBottom: "1px solid rgba(31,94,70,0.06)" }}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <Link href="/" className="flex min-h-11 shrink-0 items-center gap-2">
            <span className="w-2 h-2 rounded-full" style={{ background: "#1F5E46", boxShadow: "0 0 8px #1F5E46" }} />
            <span className="serif text-base font-semibold leading-none" style={{ color: "#17191E" }}>StockSense <span className="mono text-xs tracking-[0.16em] align-middle" style={{ color: "#6E7075" }}>AI</span></span>
          </Link>
          <Link href="/dashboard" className="mono inline-flex min-h-11 items-center text-xs hover:underline" style={{ color: "#3C3E44" }}>
            / dashboard
          </Link>
          <span className="mono text-xs" style={{ color: "#3C3E44" }}>/ sentiment</span>
        </div>
        <button onClick={refetch}
          className="flex min-h-11 shrink-0 items-center gap-2 px-3 py-1.5 rounded text-xs"
          style={{ background: "rgba(31,94,70,0.06)", border: "1px solid rgba(31,94,70,0.3)", color: "#1F5E46" }}>
          <RefreshCw size={12} />
          <span className="orb tracking-widest">Refresh</span>
        </button>
      </nav>

      <div className="p-5 space-y-5">
        <div>
          <h1 className="orb text-2xl font-semibold" style={{ color: "#17191E" }}>Sentiment analysis</h1>
          <p className="text-base mt-1" style={{ color: "#6E7075" }}>
            FinBERT (ProsusAI/finbert) — financial sentiment from news headlines
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex gap-2 flex-wrap">
            {TICKERS.slice(0, 7).map((t) => (
              <button key={t} onClick={() => setTicker(t)} aria-pressed={ticker === t}
                className="orb min-h-11 min-w-11 text-xs px-3 py-1.5 rounded transition-colors duration-200 motion-reduce:transition-none"
                style={{
                  background: ticker === t ? "rgba(31,94,70,0.12)" : "#FFFFFF",
                  border: `1px solid ${ticker === t ? "rgba(31,94,70,0.4)" : "rgba(23,25,30,0.10)"}`,
                  color: ticker === t ? "#1F5E46" : "#6E7075",
                }}>
                {t}
              </button>
            ))}
          </div>
          <div className="flex gap-2 flex-wrap">
            {[6, 12, 24, 48].map((h) => (
              <button key={h} onClick={() => setHours(h)} aria-pressed={hours === h}
                className="mono min-h-11 min-w-11 text-xs px-3 py-1.5 rounded transition-colors duration-200 motion-reduce:transition-none"
                style={{
                  background: hours === h ? "rgba(66,81,168,0.1)" : "transparent",
                  border: `1px solid ${hours === h ? "rgba(66,81,168,0.4)" : "rgba(66,81,168,0.1)"}`,
                  color: hours === h ? "#4251A8" : "#6E7075",
                }}>
                {h}H
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div role="alert" className="p-4 rounded-lg flex items-center gap-3 text-base break-words"
            style={{ background: "rgba(163,58,49,0.08)", border: "1px solid rgba(163,58,49,0.25)", color: "#A33A31" }}>
            <AlertTriangle size={16} className="shrink-0" />{error}
          </div>
        )}

        {loading ? (
          <div role="status" className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <span className="sr-only">Loading sentiment for {ticker}</span>
            <div className="card p-6"><Skeleton className="h-48 w-full" /></div>
            <div className="md:col-span-2 card p-6"><Skeleton className="h-48 w-full" /></div>
          </div>
        ) : data ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <div className="card min-w-0 p-6 flex flex-col items-center justify-center gap-4">
              <SentimentGauge score={data.finbert_score} />
              <div className="w-full space-y-2 mt-2">
                {[
                  { label: "NEWS COUNT",   value: String(data.news_count),                              color: "#4251A8" },
                  { label: "REDDIT SCORE", value: data.reddit_score?.toFixed(3) ?? "N/A",                 color: "#6B5CA5" },
                  { label: "SOURCE",       value: data.source.toUpperCase(),                             color: "#6E7075" },
                  { label: "SCORED AT",    value: data.scored_at ? data.scored_at.slice(0, 16) : "Unknown", color: "#6E7075" },
                ].map(({ label, value, color }) => (
                  <div key={label} className="flex flex-wrap justify-between gap-x-3 gap-y-1 py-1.5 px-3 rounded"
                    style={{ background: "rgba(23,25,30,0.03)", border: "1px solid rgba(23,25,30,0.06)" }}>
                    <span className="mono text-xs" style={{ color: "#6E7075", letterSpacing: "0.1em" }}>{label}</span>
                    <span className="orb text-xs font-bold" style={{ color }}>{value}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="md:col-span-2 card min-w-0 p-6">
              <div className="mono text-xs mb-4 tracking-widest uppercase" style={{ color: "#6E7075" }}>
                Top headlines · {ticker}
              </div>
              {headlines.length === 0 ? (
                <div className="p-4 rounded-lg" style={{ background: "rgba(66,81,168,0.04)", border: "1px solid rgba(66,81,168,0.1)" }}>
                  <p className="text-base" style={{ color: "#6E7075" }}>
                    No headlines available. Configure <span style={{ color: "#8A6430" }}>NEWS_API_KEY</span> in backend <span style={{ color: "#8A6430" }}>.env</span>.
                  </p>
                </div>
              ) : (
                <ul className="space-y-3">
                  {headlines.map((h, i) => (
                    <motion.li
                      key={`${h.url}-${h.title}-${i}`}
                      initial={{ opacity: 0, x: -8 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ duration: reduceMotion ? 0 : 0.18, ease: "easeOut" }}
                      className="p-3 rounded-lg"
                      style={{ background: "#FBFAF6", border: "1px solid rgba(23,25,30,0.06)" }}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <p className="text-base flex-1 min-w-0 break-words" style={{ color: "#3C3E44", lineHeight: 1.6 }}>{h.title}</p>
                        {h.url && (
                          <a href={h.url} target="_blank" rel="noopener noreferrer"
                            aria-label={`Read headline: ${h.title} (opens in a new tab)`}
                            className="shrink-0 p-1" style={{ color: "#4251A8" }}>
                            <ExternalLink size={16} />
                          </a>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mt-2">
                        <span className="mono text-xs break-words" style={{ color: "#6E7075" }}>{h.source}</span>
                        {h.score != null && (
                          <span className="mono text-xs" style={{ color: sentimentColor(h.score) }}>
                            {h.score >= 0 ? "+" : ""}{h.score.toFixed(3)}
                          </span>
                        )}
                      </div>
                    </motion.li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
