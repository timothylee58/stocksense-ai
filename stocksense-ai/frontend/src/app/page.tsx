"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import {
  Activity, ArrowRight, Boxes, BrainCircuit, Database, Lock, Radio,
} from "lucide-react";

// ─── Research palette ────────────────────────────────────────────────────────
const C = {
  bg: "#F6F4EF",
  panel: "#FFFFFF",
  line: "#E6E2D9",
  lineStrong: "#D8D3C8",
  ink: "#17191E",
  inkSoft: "#3C3E44",
  muted: "#62666B",
  faint: "#706C63",
  accent: "#1F5E46",
  accentSoft: "#E9F1EC",
  danger: "#A33A31",
  warn: "#8A6430",
  info: "#4251A8",
  plum: "#6B5CA5",
};

const EASE = [0.22, 1, 0.36, 1] as const;

// ─── 3D Neural Network ────────────────────────────────────────────────────────
// Pure math: rotates nodes in 3D, projects to 2D with perspective. No libraries.

const LAYERS = [4, 6, 6, 2];
const LAYER_COLORS = [C.accent, C.inkSoft, C.muted, C.danger];
const RING_R = 70;
const LAYER_GAP = 138;
const FOV = 720;
const SVG_W = 560;
const SVG_H = 400;

type Pt3 = { x: number; y: number; z: number; layer: number };
type Projected = Pt3 & { px: number; py: number; depth: number; scale: number };

function buildNetwork(): { nodes: Pt3[]; edges: [number, number][] } {
  const nodes: Pt3[] = [];
  LAYERS.forEach((count, li) => {
    const x = (li - (LAYERS.length - 1) / 2) * LAYER_GAP;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 - Math.PI / 2;
      nodes.push({ x, y: count > 1 ? Math.sin(a) * RING_R : 0, z: count > 1 ? Math.cos(a) * RING_R : 0, layer: li });
    }
  });
  const edges: [number, number][] = [];
  let off = 0;
  LAYERS.forEach((cnt, li) => {
    if (li < LAYERS.length - 1) {
      const nextOff = off + cnt;
      for (let i = 0; i < cnt; i++)
        for (let j = 0; j < LAYERS[li + 1]; j++)
          edges.push([off + i, nextOff + j]);
    }
    off += cnt;
  });
  return { nodes, edges };
}

const { nodes: NET_NODES, edges: NET_EDGES } = buildNetwork();

function projectPt(n: Pt3, ry: number): Projected {
  const cos = Math.cos(ry), sin = Math.sin(ry);
  const rx = n.x * cos - n.z * sin;
  const rz = n.x * sin + n.z * cos;
  const s = FOV / (FOV + rz + 380);
  return { ...n, px: SVG_W / 2 + rx * s, py: SVG_H / 2 + n.y * s, depth: rz, scale: s };
}

function NeuralNet3D() {
  const svgRef = useRef<SVGSVGElement>(null);
  const [angle, setAngle] = useState(0.4);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame: number | null = null;
    let previousTime: number | null = null;
    let currentAngle = 0.4;
    let inView = false;

    const canAnimate = () =>
      inView && !reducedMotion.matches && document.visibilityState === "visible";

    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      previousTime = null;
    };

    const tick = (time: number) => {
      frame = null;
      if (!canAnimate()) {
        previousTime = null;
        return;
      }
      if (previousTime !== null) {
        // Time-based rotation stays gentle across refresh rates and never jumps on resume.
        currentAngle += Math.min(time - previousTime, 50) * 0.00012;
        setAngle(currentAngle);
      }
      previousTime = time;
      frame = requestAnimationFrame(tick);
    };

    const syncAnimation = () => {
      if (canAnimate()) {
        if (frame === null) frame = requestAnimationFrame(tick);
      } else {
        stop();
      }
    };

    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting && entry.intersectionRatio >= 0.01;
      syncAnimation();
    }, { threshold: 0.01 });
    observer.observe(svg);
    reducedMotion.addEventListener("change", syncAnimation);
    document.addEventListener("visibilitychange", syncAnimation);

    return () => {
      observer.disconnect();
      reducedMotion.removeEventListener("change", syncAnimation);
      document.removeEventListener("visibilitychange", syncAnimation);
      stop();
    };
  }, []);

  const pts: Projected[] = useMemo(() => NET_NODES.map((n) => projectPt(n, angle)), [angle]);

  const sortedEdges = useMemo(
    () => [...NET_EDGES].sort((a, b) => {
      const da = (pts[a[0]].depth + pts[a[1]].depth) / 2;
      const db = (pts[b[0]].depth + pts[b[1]].depth) / 2;
      return da - db;
    }),
    [pts]
  );

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${SVG_W} ${SVG_H}`}
      width={SVG_W}
      height={SVG_H}
      role="img"
      aria-label="Illustrative neural network, not a live market signal"
      style={{ display: "block", width: "100%", height: "auto" }}
    >
      <defs>
        <radialGradient id="bg-halo" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={C.accent} stopOpacity="0.07" />
          <stop offset="100%" stopColor={C.accent} stopOpacity="0" />
        </radialGradient>
      </defs>

      <ellipse cx={SVG_W / 2} cy={SVG_H / 2} rx={240} ry={180} fill="url(#bg-halo)" />

      {sortedEdges.map(([a, b], i) => {
        const pa = pts[a], pb = pts[b];
        const d = (pa.depth + pb.depth) / 2;
        const op = Math.max(0.03, Math.min(0.26, (d + 360) / 750));
        return (
          <line key={i}
            x1={pa.px} y1={pa.py} x2={pb.px} y2={pb.py}
            stroke={LAYER_COLORS[pa.layer]} strokeWidth={0.6} strokeOpacity={op}
          />
        );
      })}

      {pts.map((p, i) => {
        const col = LAYER_COLORS[p.layer];
        const r = Math.max(2.6, 6.6 * p.scale);
        const op = Math.max(0.28, Math.min(0.95, (p.depth + 400) / 620));
        return (
          <g key={i} opacity={op}>
            <circle cx={p.px} cy={p.py} r={r * 2.6} fill={col} fillOpacity={0.07} />
            <circle cx={p.px} cy={p.py} r={r} fill={col} />
          </g>
        );
      })}
    </svg>
  );
}

// ─── Motion helpers ───────────────────────────────────────────────────────────

function Reveal({
  children, className,
}: {
  children: React.ReactNode; className?: string;
}) {
  const reducedMotion = useReducedMotion();

  return (
    <motion.div
      className={`landing-reveal ${className ?? ""}`}
      initial={{ opacity: 0, y: 16 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.1 }}
      transition={{ duration: reducedMotion ? 0 : 0.4, ease: EASE }}
    >
      {children}
    </motion.div>
  );
}

// ─── Page Data ────────────────────────────────────────────────────────────────

const STEPS = [
  {
    num: "01",
    tag: "Coverage",
    title: "Check the model coverage",
    desc: "Forecast models are trained for 8 tickers. Next-trading-day UP / DOWN direction is NVDA-only. A missing model bundle is unavailable, not replaced by a rule-based fallback.",
  },
  {
    num: "02",
    tag: "Data context",
    title: "Read the source and timestamp",
    desc: "Yahoo daily-close polling is delayed data, not a live quote feed. Check the observation date before comparing a forecast with market prices.",
  },
  {
    num: "03",
    tag: "Research",
    title: "Compare signals and uncertainty",
    desc: "Review forecasts, confidence, and technical context together. A model estimate is a research input, not a guarantee or a recommendation to trade.",
  },
  {
    num: "04",
    tag: "Local paper only",
    title: "Review risk before a simulation",
    desc: "The public dashboard is read-only. Paper / SIMULATE sessions run locally, with risk checks and a reviewable journal; they do not place real-money orders.",
  },
];

const FEATURES = [
  { icon: BrainCircuit, accent: C.accent, tint: C.accentSoft, title: "Trained forecasts", desc: "LSTM and XGBoost forecasts cover 8 trained tickers. Missing model bundles are shown as unavailable, with no rule-based fallback." },
  { icon: Radio, accent: C.info, tint: "#ECEEF9", title: "Delayed daily data", desc: "Yahoo daily-close polling supplies delayed observations. A refreshed connection does not make those prices live." },
  { icon: Database, accent: C.warn, tint: "#F7EFE1", title: "Source and freshness", desc: "Read the source and observation timestamp alongside cached research. Refreshing the view does not imply a new market observation." },
  { icon: Activity, accent: C.accent, tint: C.accentSoft, title: "NVDA direction research", desc: "Next-trading-day UP / DOWN direction is available for NVDA only. Confidence expresses model uncertainty, not a promise of performance." },
  { icon: Lock, accent: C.plum, tint: "#F0EDF7", title: "Public, read-only access", desc: "Explore research without a connected brokerage account. The public dashboard does not submit orders or start trading sessions." },
  { icon: Boxes, accent: C.info, tint: "#ECEEF9", title: "Local paper review", desc: "Local paper / SIMULATE sessions support risk checks and journal review. Simulated outcomes are not real-money execution results." },
];

const STATS = [
  { label: "Forecast coverage", value: "8 trained tickers" },
  { label: "Direction", value: "NVDA only" },
  { label: "Price context", value: "Delayed daily close" },
  { label: "Public access", value: "Read-only" },
  { label: "Paper sessions", value: "Local / SIMULATE" },
  { label: "Missing bundles", value: "Unavailable" },
];

// ─── Landing Page ─────────────────────────────────────────────────────────────

export default function LandingPage() {
  return (
    <div className="min-h-screen" style={{ background: C.bg, color: C.ink }}>

      {/* ── NAV ──────────────────────────────────────────────────────────────── */}
      <nav
        aria-label="Main navigation"
        className="fixed inset-x-0 top-0 z-50 flex items-center justify-between gap-3 px-5 py-3 md:px-10"
        style={{
          background: C.bg,
          borderBottom: `1px solid ${C.line}`,
        }}
      >
        <Link href="/" className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: C.accent }} />
          <span className="serif text-[19px] font-semibold tracking-tight">StockSense</span>
          <span className="mono text-xs uppercase tracking-[0.08em]" style={{ color: C.faint }}>AI</span>
        </Link>
        <div className="flex items-center gap-3 md:gap-6">
          <a href="#steps" className="hidden items-center text-sm font-medium underline-offset-4 hover:underline sm:inline-flex" style={{ color: C.inkSoft }}>
            Workflow
          </a>
          <a href="#features" className="hidden items-center text-sm font-medium underline-offset-4 hover:underline sm:inline-flex" style={{ color: C.inkSoft }}>
            Capabilities
          </a>
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium"
            style={{ background: C.accent, color: C.panel }}
          >
            Dashboard <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </nav>

      {/* ── HERO ─────────────────────────────────────────────────────────────── */}
      <main>
      <section className="relative flex min-h-svh items-center pb-16 pt-32 lg:pb-28">
        <div className="mx-auto grid w-full max-w-7xl grid-cols-1 items-center gap-12 px-6 md:px-10 lg:grid-cols-2 lg:gap-10">
          <Reveal className="min-w-0">
            <div
              className="mb-8 inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5"
              style={{ borderColor: C.line, background: C.panel }}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: C.accent }} />
              <span className="mono text-xs uppercase tracking-[0.1em]" style={{ color: C.muted }}>
                Stock research, in context
              </span>
            </div>

            <h1
              className="serif font-medium leading-[1.04]"
              style={{ fontSize: "clamp(2.75rem, 5.4vw, 4.75rem)" }}
            >
              Research signals.{" "}
              <br />
              <em style={{ color: C.accent }}>Understand risk.</em>
            </h1>

            <p className="mt-7 max-w-lg text-base leading-relaxed" style={{ color: C.muted }}>
              Explore forecasts for 8 trained tickers and NVDA-only next-trading-day direction.
              Read the data, confidence, and limitations before drawing a conclusion.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                href="/dashboard"
                className="inline-flex items-center gap-2 rounded-full px-6 py-3.5 text-base font-medium"
                style={{ background: C.accent, color: C.panel }}
              >
                Open dashboard <ArrowRight size={16} aria-hidden="true" />
              </Link>
              <a
                href="#steps"
                className="inline-flex items-center gap-2 rounded-full border px-6 py-3.5 text-base font-medium transition-colors hover:bg-white"
                style={{ borderColor: C.lineStrong, color: C.inkSoft }}
              >
                Research workflow
              </a>
            </div>

            <p className="mt-8 max-w-lg text-sm leading-relaxed" style={{ color: C.faint }}>
              Public read-only research. Yahoo daily-close polling is delayed, not live.
              Paper / SIMULATE sessions are local only.
            </p>
          </Reveal>

          <Reveal className="mx-auto w-full min-w-0 max-w-[560px]">
            <figure>
              <div className="relative flex items-center justify-center">
                <div className="pointer-events-none absolute aspect-square w-[78%] max-w-[440px] rounded-full border" style={{ borderColor: C.line }} />
                <div className="pointer-events-none absolute aspect-square w-[59%] max-w-[330px] rounded-full border" style={{ borderColor: C.line }} />
                <NeuralNet3D />

                <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-around gap-2">
                  {["INPUT", "LSTM", "XGB", "OUTPUT"].map((label, i) => (
                    <span key={label} className="mono text-xs uppercase tracking-[0.08em]" style={{ color: LAYER_COLORS[i] }}>
                      {label}
                    </span>
                  ))}
                </div>
              </div>
              <figcaption className="mt-5 text-center text-xs leading-relaxed" style={{ color: C.faint }}>
                Model illustration · not live market activity
              </figcaption>
            </figure>
          </Reveal>
        </div>
      </section>

      {/* ── STATS BAR ─────────────────────────────────────────────────────────── */}
      <div style={{ borderTop: `1px solid ${C.line}`, borderBottom: `1px solid ${C.line}` }}>
        <dl className="mx-auto grid max-w-7xl grid-cols-2 gap-x-6 gap-y-6 px-6 py-7 sm:grid-cols-3 md:px-10 lg:grid-cols-6">
          {STATS.map(({ label, value }) => (
            <div key={label} className="min-w-0">
              <dt className="eyebrow mb-2">{label}</dt>
              <dd className="text-base font-medium leading-snug" style={{ color: C.ink }}>{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      {/* ── RESEARCH WORKFLOW ─────────────────────────────────────────────────── */}
      <section id="steps" className="scroll-mt-24 py-20 md:py-28">
        <div className="mx-auto max-w-5xl px-6 md:px-10">
          <Reveal>
            <div className="eyebrow mb-4">Research workflow</div>
            <h2 className="serif text-[clamp(2.2rem,4.6vw,3.4rem)] font-medium leading-[1.05]">
              From a signal <em style={{ color: C.accent }}>to a better question.</em>
            </h2>
          </Reveal>

          <Reveal>
            <div className="mt-10 overflow-hidden rounded-2xl border bg-white md:mt-14" style={{ borderColor: C.line }}>
              <div className="border-b px-5 py-4 md:px-8" style={{ borderColor: C.line }}>
                <span className="mono text-xs tracking-[0.08em]" style={{ color: C.faint }}>
                  StockSense · research notes
                </span>
              </div>

              <ol>
                {STEPS.map((step, i) => (
                  <li
                    key={step.num}
                    className="grid grid-cols-[28px_minmax(0,1fr)] gap-3 px-5 py-7 md:grid-cols-[48px_minmax(0,1fr)] md:gap-5 md:px-8 md:py-8"
                    style={{ borderTop: i === 0 ? "none" : `1px solid ${C.line}` }}
                  >
                    <span className="mono pt-1 text-sm" style={{ color: C.accent }} aria-hidden="true">
                      {step.num}
                    </span>
                    <div>
                      <h3 className="mb-3 text-base font-semibold" style={{ color: C.ink }}>
                        {step.title}
                      </h3>
                      <p className="mb-4 max-w-2xl text-base leading-relaxed" style={{ color: C.muted }}>
                        {step.desc}
                      </p>
                      <span
                        className="mono inline-flex rounded-full border px-2.5 py-1 text-xs uppercase tracking-[0.08em]"
                        style={{ borderColor: C.line, color: C.inkSoft, background: C.bg }}
                      >
                        {step.tag}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>

              <p className="border-t px-5 py-4 text-sm leading-relaxed md:px-8" style={{ borderColor: C.line, color: C.faint }}>
                Research only. Forecasts can be wrong; simulated results do not establish future returns.
              </p>
            </div>
          </Reveal>
        </div>
      </section>

      {/* ── FEATURES ──────────────────────────────────────────────────────────── */}
      <section id="features" className="scroll-mt-24 pb-20 md:pb-28">
        <div className="mx-auto max-w-6xl px-6 md:px-10">
          <Reveal>
            <div className="eyebrow mb-4">Capabilities & boundaries</div>
            <h2 className="serif text-[clamp(2.2rem,4.6vw,3.4rem)] font-medium leading-[1.05]">
              Know what <em style={{ color: C.accent }}>you are reading.</em>
            </h2>
          </Reveal>

          <div className="mt-10 grid grid-cols-1 gap-4 md:mt-14 md:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((feature) => {
              const Icon = feature.icon;
              return (
                <Reveal key={feature.title}>
                  <div
                    className="h-full rounded-2xl border bg-white p-6 md:p-7"
                    style={{ borderColor: C.line }}
                  >
                    <div className="mb-5 flex h-9 w-9 items-center justify-center rounded-full" style={{ background: feature.tint }}>
                      <Icon size={18} style={{ color: feature.accent }} aria-hidden="true" />
                    </div>
                    <h3 className="mb-3 text-base font-semibold">{feature.title}</h3>
                    <p className="text-base leading-relaxed" style={{ color: C.muted }}>{feature.desc}</p>
                  </div>
                </Reveal>
              );
            })}
          </div>
        </div>
      </section>

      {/* ── CTA ───────────────────────────────────────────────────────────────── */}
      <section className="pb-20 md:pb-28">
        <div className="mx-auto max-w-5xl px-6 md:px-10">
          <Reveal>
            <div
              className="rounded-2xl border px-6 py-14 text-center md:px-8 md:py-20"
              style={{ borderColor: C.line, background: C.panel }}
            >
              <div className="eyebrow mb-5">Research, with perspective</div>
              <h2 className="serif text-[clamp(2.4rem,5vw,4rem)] font-medium leading-[1.05]">
                Read the signal.{" "}
                <br />
                <em style={{ color: C.accent }}>Keep the context.</em>
              </h2>
              <p className="mx-auto mt-6 max-w-lg text-base leading-relaxed" style={{ color: C.muted }}>
                Explore available forecasts, check their timestamps, and understand their limits.
                The public dashboard is read-only; it is not financial advice.
              </p>
              <Link
                href="/dashboard"
                className="mt-8 inline-flex items-center gap-2 rounded-full px-7 py-3.5 text-base font-medium"
                style={{ background: C.accent, color: C.panel }}
              >
                Open dashboard <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </div>
          </Reveal>
        </div>
      </section>
      </main>

      {/* ── FOOTER ────────────────────────────────────────────────────────────── */}
      <footer style={{ borderTop: `1px solid ${C.line}` }}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-8 md:px-10">
          <div className="flex items-center gap-2.5">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: C.accent }} />
            <span className="serif text-lg font-semibold">StockSense AI</span>
          </div>
          <span className="text-xs leading-relaxed" style={{ color: C.faint }}>
            Research only · delayed data · local paper / SIMULATE only
          </span>
        </div>
      </footer>
    </div>
  );
}
