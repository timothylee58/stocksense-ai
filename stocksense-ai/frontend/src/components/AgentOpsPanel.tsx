"use client";

import React, { useEffect, useState } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

const C = {
  panel: "#FFFFFF",
  line: "#E6E2D9",
  ink: "#17191E",
  muted: "#6E7075",
  faint: "#9C978D",
  accent: "#1F5E46",
  accentSoft: "#E9F1EC",
  danger: "#A33A31",
  dangerSoft: "#F9EBE8",
  warn: "#8A6430",
  warnSoft: "#F7EFE1",
};

type RunRow = {
  run_id: string;
  phase?: string | null;
  status: string;
  recorded_at?: string | null;
  strategy_version: string;
};

type Reconciliation = {
  ok: boolean | null;
  matched: number;
  ledger_executions: number;
  broker_orders: number;
  breaks: string[];
  checked_at: string;
};

type JournalVerify = { hash_chain_ok: boolean | null; breaks: string[] };

type Resource<T> =
  | { status: "checking" | "unavailable"; data: null }
  | { status: "ready"; data: T };

type Health = "checking" | "ok" | "broken" | "unavailable";

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error("Endpoint unavailable");
  return response.json();
}

function health(status: Resource<unknown>["status"], ok: boolean | null | undefined): Health {
  if (status !== "ready") return status;
  return ok === true ? "ok" : ok === false ? "broken" : "unavailable";
}

const STATUS_COLOR: Record<string, string> = {
  completed: C.accent,
  running: C.warn,
  halted: C.danger,
  aborted: C.danger,
};

function Chip({ label, state, detail }: { label: string; state: Health; detail?: string }) {
  const color = state === "ok" ? C.accent : state === "broken" ? C.danger : C.warn;
  const background = state === "ok" ? C.accentSoft : state === "broken" ? C.dangerSoft : C.warnSoft;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-2"
      style={{ background, border: `1px solid ${C.line}` }}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} />
      <span className="text-xs" style={{ color }}>
        {label}
      </span>
      {detail && (
        <span className="text-xs" style={{ color: C.muted }}>
          {detail}
        </span>
      )}
    </div>
  );
}

export default function AgentOpsPanel() {
  const [runsResult, setRunsResult] = useState<Resource<RunRow[]>>({ status: "checking", data: null });
  const [reconResult, setReconResult] = useState<Resource<Reconciliation>>({ status: "checking", data: null });
  const [chainResult, setChainResult] = useState<Resource<JournalVerify>>({ status: "checking", data: null });

  useEffect(() => {
    let alive = true;
    let current: AbortController | null = null;
    const load = async () => {
      // Do not let a slow poll overlap and overwrite a later result.
      if (!alive || current) return;
      const controller = new AbortController();
      current = controller;
      setRunsResult({ status: "checking", data: null });
      setReconResult({ status: "checking", data: null });
      setChainResult({ status: "checking", data: null });

      const isCurrent = () => alive && current === controller && !controller.signal.aborted;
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
        current = null;
        setRunsResult((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
        setReconResult((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
        setChainResult((state) => state.status === "checking" ? { status: "unavailable", data: null } : state);
      }, 10_000);
      controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });

      await Promise.all([
        publish(readJson<{ runs: RunRow[] }>("/api/agents/runs?limit=5", controller.signal).then((body) => {
          if (!Array.isArray(body?.runs)) throw new Error("Sessions unavailable");
          return body.runs;
        }), setRunsResult),
        publish(readJson<Reconciliation>("/api/agents/reconciliation", controller.signal).then((body) => {
          if (typeof body?.ok !== "boolean" || !Array.isArray(body.breaks)) {
            throw new Error("Reconciliation unavailable");
          }
          return body;
        }), setReconResult),
        publish(readJson<JournalVerify>("/api/agents/journal/verify", controller.signal).then((body) => {
          if (typeof body?.hash_chain_ok !== "boolean" || !Array.isArray(body.breaks)) {
            throw new Error("Journal verification unavailable");
          }
          return body;
        }), setChainResult),
      ]);

      clearTimeout(deadline);
      if (isCurrent()) current = null;
    };
    const initial = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      alive = false;
      current?.abort();
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, []);

  const runs = runsResult.data ?? [];
  const recon = reconResult.data;
  const chain = chainResult.data;
  const reconHealth = health(reconResult.status, recon?.ok);
  const chainHealth = health(chainResult.status, chain?.hash_chain_ok);
  const unavailable = [
    runsResult.status === "unavailable" ? "Agent sessions" : null,
    reconHealth === "unavailable" ? "Reconciliation" : null,
    chainHealth === "unavailable" ? "Journal verification" : null,
  ].filter(Boolean);
  const breaks = [...(recon?.breaks ?? []), ...(chain?.breaks ?? [])];

  return (
    <div className="card min-w-0 p-5 tabular-nums" style={{ fontFamily: "var(--font-inter, var(--font-sans))" }}>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="serif text-[17px] font-semibold" style={{ fontFamily: "var(--font-newsreader, var(--font-display))" }}>Agent operations</h3>
          <p className="mt-1 text-[12px]" style={{ color: C.muted }}>
            Recorded paper sessions · ledger and reconciliation checks · refresh every 30s
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Chip
            label={reconHealth === "ok" ? "Reconciliation OK"
              : reconHealth === "broken" ? "Reconciliation break"
                : reconHealth === "checking" ? "Reconciliation checking" : "Reconciliation unavailable"}
            state={reconHealth}
            detail={recon && Number.isFinite(recon.matched) && Number.isFinite(recon.ledger_executions)
              ? `${recon.matched}/${recon.ledger_executions} matched` : undefined}
          />
          <Chip
            label={chainHealth === "ok" ? "Journal chain OK"
              : chainHealth === "broken" ? "Journal chain broken"
                : chainHealth === "checking" ? "Journal chain checking" : "Journal chain unavailable"}
            state={chainHealth}
            detail={chain ? `${chain.breaks.length} breaks` : undefined}
          />
        </div>
      </div>

      {unavailable.length > 0 && (
        <div
          role="status"
          className="mb-4 rounded-lg px-3 py-2 text-xs"
          style={{ background: C.warnSoft, color: C.warn, border: `1px solid ${C.line}` }}
        >
          {unavailable.join(" · ")} unavailable. Retrying on the next poll; previous results are not current verification.
        </div>
      )}

      {runsResult.status !== "ready" || runs.length === 0 ? (
        <p className="text-xs" role="status" style={{ color: C.muted }}>
          {runsResult.status === "checking" ? "Checking agent sessions…"
            : runsResult.status === "unavailable" ? "Agent sessions unavailable."
              : "No agent sessions recorded."}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="text-xs uppercase tracking-[0.12em]" style={{ color: C.faint }}>
                <th className="pb-2 pr-4 font-normal">Session</th>
                <th className="pb-2 pr-4 font-normal">Phase</th>
                <th className="pb-2 pr-4 font-normal">Status</th>
                <th className="pb-2 pr-4 font-normal">Strategy</th>
                <th className="pb-2 font-normal">Recorded</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.run_id} className="border-t text-[12px]" style={{ borderColor: C.line }}>
                  <td className="py-2 pr-4" style={{ color: C.ink }}>
                    {run.run_id.replace(/^run-/, "")}
                  </td>
                  <td className="py-2 pr-4" style={{ color: C.muted }}>
                    {run.phase || "Unknown"}
                  </td>
                  <td className="py-2 pr-4" style={{ color: STATUS_COLOR[run.status] ?? C.ink }}>
                    {run.status}
                  </td>
                  <td className="py-2 pr-4" style={{ color: C.muted }}>
                    {run.strategy_version}
                  </td>
                  <td className="py-2" style={{ color: C.faint }}>
                    {run.recorded_at ? run.recorded_at.replace("T", " ").slice(0, 19) : "Unknown"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {breaks.length > 0 && (
        <ul className="mt-4 space-y-1">
          {breaks.map((b) => (
            <li key={b} className="text-xs break-words" style={{ color: C.danger }}>
              • {b}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
