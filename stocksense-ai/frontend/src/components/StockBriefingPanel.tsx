"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ChevronRight, RefreshCw, Sparkles, AlertTriangle, Users, TrendingUp, FileText } from "lucide-react";
import type { BriefingResponse, BriefingSection } from "@/types/stock";
import { api, errorMessage } from "@/lib/api";

const C = {
  line: "#E6E2D9",
  ink: "#17191E",
  inkSoft: "#3C3E44",
  muted: "#6E7075",
  faint: "#9C978D",
  accent: "#1F5E46",
  accentSoft: "#E9F1EC",
  danger: "#A33A31",
  dangerSoft: "#F9EBE8",
  info: "#4251A8",
  infoSoft: "#ECEEF9",
  warn: "#8A6430",
  warnSoft: "#F7EFE1",
  plum: "#6B5CA5",
  plumSoft: "#F0EDF7",
  panel: "#FFFFFF",
  bg: "#F6F4EF",
};

const SECTION_META: {
  key: keyof Pick<BriefingResponse, "sector_context" | "risk_flags" | "peer_comparison" | "analyst_framing">;
  label: string;
  icon: React.ReactNode;
  accent: string;
  tint: string;
}[] = [
  { key: "sector_context",  label: "Sector context",   icon: <TrendingUp size={11} />,     accent: C.info,    tint: C.infoSoft },
  { key: "risk_flags",      label: "Risk flags",       icon: <AlertTriangle size={11} />,  accent: C.danger,  tint: C.dangerSoft },
  { key: "peer_comparison", label: "Peer comparison",  icon: <Users size={11} />,          accent: C.plum,    tint: C.plumSoft },
  { key: "analyst_framing", label: "Analyst framing",  icon: <FileText size={11} />,       accent: C.warn,    tint: C.warnSoft },
];

function BriefingSectionCard({
  title,
  icon,
  accent,
  tint,
  section,
}: {
  title: string;
  icon: React.ReactNode;
  accent: string;
  tint: string;
  section: BriefingSection;
}) {
  return (
    <div
      className="rounded-xl border p-4"
      style={{ background: C.panel, borderColor: C.line }}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="flex h-5 w-5 items-center justify-center rounded-full" style={{ background: tint, color: accent }}>
          {icon}
        </span>
        <span className="mono text-xs uppercase tracking-[0.16em]" style={{ color: C.faint }}>
          {title}
        </span>
      </div>
      <p className="mb-2.5 text-base font-semibold leading-snug" style={{ color: C.ink }}>
        {section.headline}
      </p>
      <ul className="space-y-1.5">
        {section.bullets.map((bullet, i) => (
          <li
            key={i}
            className="flex items-start gap-2 text-base leading-relaxed"
            style={{ color: C.muted }}
          >
            <ChevronRight size={11} className="mt-0.5 shrink-0" style={{ color: accent }} />
            {bullet}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SkeletonLine({ w }: { w: string }) {
  return (
    <div
      aria-hidden="true"
      className="rounded"
      style={{ height: 8, width: w, background: "rgba(23,25,30,0.06)" }}
    />
  );
}

function BriefingSkeleton() {
  return (
    <div className="space-y-3">
      {[...Array(4)].map((_, i) => (
        <div
          key={i}
          className="space-y-2 rounded-xl border p-4"
          style={{ background: C.panel, borderColor: C.line }}
        >
          <SkeletonLine w="40%" />
          <SkeletonLine w="80%" />
          <SkeletonLine w="70%" />
          <SkeletonLine w="65%" />
          <SkeletonLine w="75%" />
        </div>
      ))}
    </div>
  );
}

export default function StockBriefingPanel({ ticker }: { ticker: string }) {
  const reduceMotion = useReducedMotion();
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ ticker, revision }), [ticker, revision]);
  const activeRequest = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{
    request: typeof request;
    data: BriefingResponse | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    activeRequest.current = controller;
    const ownsRequest = () => activeRequest.current === controller && !controller.signal.aborted;

    async function load() {
      try {
        const data = await api.briefing(request.ticker, controller.signal);
        if (ownsRequest()) setResult({ request, data, error: null });
      } catch (error) {
        if (ownsRequest()) {
          setResult({ request, data: null, error: errorMessage(error, "Briefing unavailable") });
        }
      }
    }

    void load();
    return () => {
      controller.abort();
      if (activeRequest.current === controller) activeRequest.current = null;
    };
  }, [request]);

  const refetch = useCallback(() => {
    activeRequest.current?.abort();
    setRevision((value) => value + 1);
  }, []);

  // A new ticker or refresh hides both prior content and errors immediately.
  const current = result?.request === request ? result : null;
  const briefing = current?.data ?? null;
  const error = current?.error ?? null;
  const loading = current === null;

  const generatedAt = briefing?.generated_at
    ? new Date(briefing.generated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div className="card min-w-0 p-5">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="flex h-5 w-5 items-center justify-center rounded-full" style={{ background: C.accentSoft, color: C.accent }}>
            <Sparkles size={11} />
          </span>
          <span className="mono text-xs uppercase tracking-[0.16em]" style={{ color: C.faint }}>
            AI stock briefing
          </span>
        </div>
        <div className="flex items-center gap-3">
          {generatedAt && !loading && (
            <span className="mono text-xs" style={{ color: C.faint }}>
              {generatedAt}
            </span>
          )}
          <button
            onClick={refetch}
            disabled={loading}
            className="mono flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs uppercase tracking-[0.08em] transition-colors duration-200 motion-reduce:transition-none hover:bg-[#FBFAF6]"
            style={{
              color: C.accent,
              borderColor: C.line,
              background: C.panel,
              opacity: loading ? 0.4 : 1,
            }}
            title="Regenerate briefing"
          >
            <RefreshCw size={12} />
            Refresh
          </button>
        </div>
      </div>

      {loading && (
        <div role="status">
          <span className="sr-only">Loading briefing for {ticker}</span>
          <BriefingSkeleton />
        </div>
      )}

      {error && (
        <motion.div
          key="error"
          role="alert"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: reduceMotion ? 0 : 0.18 }}
          className="flex flex-col items-center gap-3 py-6 text-center"
        >
          <AlertTriangle size={18} style={{ color: C.danger }} />
          <p className="text-base break-words" style={{ color: C.danger }}>
            {error}
          </p>
          <button
            onClick={refetch}
            className="mono rounded-full border px-3 py-1.5 text-xs uppercase tracking-[0.08em]"
            style={{ color: C.accent, borderColor: C.line, background: C.panel }}
          >
            Retry
          </button>
        </motion.div>
      )}

      {briefing && (
        <motion.div
          key={`briefing-${ticker}-${revision}`}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reduceMotion ? 0 : 0.18, ease: "easeOut" }}
          className="space-y-3"
        >
          {/* Overall summary */}
          <div
            className="rounded-xl px-4 py-3.5"
            style={{ background: C.accentSoft, border: `1px solid ${C.line}` }}
          >
            <p className="text-base leading-relaxed" style={{ color: C.inkSoft }}>
              {briefing.overall_summary}
            </p>
          </div>

          {/* Four sections */}
          {SECTION_META.map(({ key, label, icon, accent, tint }) => (
            <BriefingSectionCard
              key={key}
              title={label}
              icon={icon}
              accent={accent}
              tint={tint}
              section={briefing[key]}
            />
          ))}
        </motion.div>
      )}
    </div>
  );
}
