// The browser's REST client for /api/v1 (DESIGN §11). Response types come
// from the server's own view functions, so they cannot drift. Errors are
// RFC 9457 problems, thrown as ApiError. Any 401 calls onUnauthorized: the
// edge has cleared the bad cookie, so the page reloads and starts as a new
// visitor (§19, Milestone 3). fetch and the reload are injected for tests.
import type { ImportResult } from "../agent/import";
import type {
  checkView,
  eventView,
  hostnameView,
  settingsView,
  sweepView
} from "../agent/views";
import type { State } from "../core/transition";

export type HostnameView = ReturnType<typeof hostnameView>;
export type CheckView = ReturnType<typeof checkView>;
export type EventView = ReturnType<typeof eventView>;
export type SettingsView = ReturnType<typeof settingsView>;
export type SweepApiView = ReturnType<typeof sweepView>;
export type HostnameDetail = HostnameView & { latest_check: CheckView | null };

export interface SettingsInput {
  saas_target: string;
  apex_ips: string[];
  grace_days_abandoned: number;
  grace_days_captive: number;
  demo_mode: boolean;
  inventory_source: "manual";
}

export interface ImportRow {
  hostname: string;
  customer_status?: "active" | "churned" | "unknown";
  customer_ref?: string | null;
}

/** POST /hostnames:import (importApi in src/agent/api.ts). */
export type ImportReply = {
  results: (
    | {
        index: number;
        outcome: "created" | "updated" | "unchanged";
        id: number;
        hostname: string;
      }
    | { index: number; error: string; detail?: string }
  )[];
  counts: Extract<ImportResult, { ok: true }>["counts"];
};

export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  [key: string]: unknown;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem
  ) {
    super(problem.detail ?? problem.title ?? `HTTP ${status}`);
    this.name = "ApiError";
  }
}

/** A reload within 10 s of the last one would loop on a persistent 401. */
export function shouldReload(lastReloadAt: number | null, now: number) {
  return lastReloadAt === null || now - lastReloadAt >= 10_000;
}

export interface ApiDeps {
  fetch: typeof fetch;
  onUnauthorized: () => void;
}

type Reply<T> = { data: T; etag: string | null };

export function createApi({ fetch, onUnauthorized }: ApiDeps) {
  async function request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; ifMatch?: string } = {}
  ): Promise<Reply<T>> {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.ifMatch !== undefined) headers["if-match"] = opts.ifMatch;
    const res = await fetch(`/api/v1${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {})
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    if (!res.ok) {
      if (res.status === 401) onUnauthorized();
      const p =
        body !== null && typeof body === "object" ? (body as Problem) : {};
      throw new ApiError(res.status, p);
    }
    return { data: body as T, etag: res.headers.get("etag") };
  }

  const query = (params: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
      if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return s === "" ? "" : `?${s}`;
  };

  return {
    getSession: () => request<{ visitor_id: string }>("GET", "/session"),
    getSettings: () =>
      request<{ settings: SettingsView | null }>("GET", "/settings"),
    putSettings: (settings: SettingsInput, ifMatch: string) =>
      request<{ settings: SettingsView; reset: number }>("PUT", "/settings", {
        body: settings,
        ifMatch
      }),
    importHostnames: (rows: ImportRow[]) =>
      request<ImportReply>("POST", "/hostnames:import", { body: rows }),
    listHostnames: (p: { state?: State; limit: number; cursor?: string }) =>
      request<{ items: HostnameView[]; next_cursor: string | null }>(
        "GET",
        `/hostnames${query({ state: p.state, limit: p.limit, cursor: p.cursor })}`
      ),
    getHostname: (id: number) =>
      request<HostnameDetail>("GET", `/hostnames/${id}`),
    getChecks: (id: number) =>
      request<{ items: CheckView[]; next_cursor: string | null }>(
        "GET",
        `/hostnames/${id}/checks${query({ limit: 30 })}`
      ),
    getEvents: (id: number) =>
      request<{ items: EventView[]; next_cursor: string | null }>(
        "GET",
        `/hostnames/${id}/events${query({ limit: 100 })}`
      ),
    requestCheck: (id: number) =>
      request<{ status: string; generation: number }>(
        "POST",
        `/hostnames/${id}/check`
      ),
    approveRelease: (id: number, etag: string) =>
      request<HostnameView>("PUT", `/hostnames/${id}/release-approval`, {
        ifMatch: etag
      }),
    cancelRelease: (id: number, etag: string) =>
      request<HostnameView>("DELETE", `/hostnames/${id}/release-approval`, {
        ifMatch: etag
      }),
    keep: (id: number, etag: string, days: number) =>
      request<HostnameView>("PUT", `/hostnames/${id}/keep`, {
        body: { days },
        ifMatch: etag
      }),
    startSweep: () =>
      request<{ sweep_id: number; total: number }>("POST", "/sweeps"),
    getSweep: (id: number) => request<SweepApiView>("GET", `/sweeps/${id}`),
    acknowledgeSweep: (id: number, etag: string) =>
      request<SweepApiView>("POST", `/sweeps/${id}/acknowledge`, {
        ifMatch: etag
      })
  };
}

export type Api = ReturnType<typeof createApi>;

const RELOAD_KEY = "hb-reloaded-at";

/** The app's client: the page's fetch, and a guarded reload on 401. */
export function browserApi(onReloadSkipped: () => void): Api {
  return createApi({
    fetch: (input, init) => globalThis.fetch(input, init),
    onUnauthorized: () => {
      let last: number | null = null;
      try {
        const v = sessionStorage.getItem(RELOAD_KEY);
        last = v === null ? null : Number(v);
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      } catch {
        // No storage: reload anyway; a loop is still bounded by the user.
      }
      if (shouldReload(last, Date.now())) location.reload();
      else onReloadSkipped();
    }
  });
}
