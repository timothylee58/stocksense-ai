"use client";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { api, errorMessage } from "@/lib/api";
import type { AnomalyResponse } from "@/types/stock";

export function useAnomalies(ticker: string, days = 30) {
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ ticker, days, revision }), [ticker, days, revision]);
  const activeRequest = useRef<AbortController | null>(null);
  const [result, setResult] = useState<{
    request: typeof request;
    data: AnomalyResponse | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    activeRequest.current = controller;
    const ownsRequest = () => activeRequest.current === controller && !controller.signal.aborted;

    async function load() {
      try {
        const data = await api.anomalies(request.ticker, request.days, controller.signal);
        if (ownsRequest()) setResult({ request, data, error: null });
      } catch (error) {
        if (ownsRequest()) {
          setResult({ request, data: null, error: errorMessage(error, "Anomalies unavailable") });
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

  // Hide previous results before effects run, including A -> B -> A changes.
  const current = result?.request === request ? result : null;
  return { data: current?.data ?? null, loading: current === null, error: current?.error ?? null, refetch };
}
