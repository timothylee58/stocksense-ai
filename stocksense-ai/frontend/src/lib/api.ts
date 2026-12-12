const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

export function errorMessage(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail.trim() || fallback;
  if (Array.isArray(detail)) {
    return detail.map((item) => errorMessage(item, "")).filter(Boolean).join("; ") || fallback;
  }
  if (detail && typeof detail === "object") {
    const error = detail as { message?: unknown; msg?: unknown; detail?: unknown };
    return errorMessage(error.message, "") || errorMessage(error.msg, "") || errorMessage(error.detail, fallback);
  }
  return fallback;
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, options);
  if (!res.ok) {
    const err: unknown = await res.json().catch(() => null);
    throw new Error(errorMessage(err, `HTTP ${res.status}`));
  }
  return res.json() as Promise<T>;
}

export const api = {
  predict: (ticker: string, signal?: AbortSignal) =>
    apiFetch<import("@/types/stock").PredictionResponse>(`/api/predict/${ticker}`, { signal }),

  pipeline: (ticker: string, forceRefresh = false) =>
    apiFetch<import("@/types/stock").PipelineResponse>(
      `/api/predict/${ticker}${forceRefresh ? "?force_refresh=true" : ""}`
    ),

  anomalies: (ticker: string, days = 30, signal?: AbortSignal) =>
    apiFetch<import("@/types/stock").AnomalyResponse>(
      `/api/anomalies/${ticker}?days=${days}`, { signal }
    ),

  sentiment: (ticker: string, hours = 24, signal?: AbortSignal) =>
    apiFetch<import("@/types/stock").SentimentResponse>(
      `/api/sentiment/${ticker}?hours=${hours}`, { signal }
    ),

  briefing: (ticker: string, signal?: AbortSignal) =>
    apiFetch<import("@/types/stock").BriefingResponse>(`/api/briefing/${ticker}`, { signal }),

  watchlist: {
    list: () => apiFetch<{ watchlist: string[] }>("/api/watchlist"),
    add: (ticker: string) =>
      apiFetch<{ status: string }>(`/api/watchlist/${ticker}`, { method: "POST" }),
    remove: (ticker: string) =>
      apiFetch<{ status: string }>(`/api/watchlist/${ticker}`, { method: "DELETE" }),
  },
};
