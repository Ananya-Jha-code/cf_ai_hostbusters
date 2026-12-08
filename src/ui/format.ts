// Display helpers for the hostname table, drawer and sweep summary. Pure.
// Class meanings follow DESIGN §6; drifted is never releasable (§16.3).
import type { AgentSweep } from "../agent/state";
import type { State } from "../core/transition";

export type Tone = "good" | "info" | "warn" | "bad" | "neutral";

export const STATE_INFO: Record<
  State,
  { label: string; tone: Tone; explain: string }
> = {
  captive: {
    label: "captive",
    tone: "bad",
    explain:
      "The customer has left, but the hostname still routes to you. A release candidate, highest priority."
  },
  abandoned: {
    label: "abandoned",
    tone: "bad",
    explain:
      "The customer has left and the hostname no longer routes to you, or routing cannot be told. A release candidate."
  },
  suspect: {
    label: "suspect",
    tone: "warn",
    explain:
      "No customer on record and not routing to you for 7 days or more. A release candidate that needs review."
  },
  drifted: {
    label: "drifted",
    tone: "warn",
    explain:
      "An active customer's hostname no longer routes to you: their DNS broke or they are leaving. Never released."
  },
  watching: {
    label: "watching",
    tone: "info",
    explain:
      "No customer on record and not routing to you, for less than 7 days. It turns suspect after 7 days if nothing changes."
  },
  healthy: {
    label: "healthy",
    tone: "good",
    explain: "No evidence of a problem."
  },
  unknown: {
    label: "not checked",
    tone: "neutral",
    explain: "Not checked yet. Start a sweep or check it now."
  },
  approved: {
    label: "approved",
    tone: "info",
    explain: "Approved for release; the grace period is running."
  },
  releasing: {
    label: "releasing",
    tone: "info",
    explain: "Being re-checked and released."
  },
  released: {
    label: "released",
    tone: "neutral",
    explain:
      "Released after a fresh check. In manual mode this is simulated: only HostBusters' own records changed."
  },
  kept: {
    label: "kept",
    tone: "neutral",
    explain: "Kept on purpose until a set date; skipped by sweeps."
  }
};

/** Tailwind classes per tone, on the kumo palette. */
export const TONE_CLASS: Record<Tone, string> = {
  good: "text-kumo-success border-kumo-success/40 bg-kumo-success/10",
  info: "text-kumo-brand border-kumo-brand/40 bg-kumo-brand/10",
  warn: "text-kumo-warning border-kumo-warning/40 bg-kumo-warning/10",
  bad: "text-kumo-danger border-kumo-danger/40 bg-kumo-danger/10",
  neutral: "text-kumo-subtle border-kumo-line bg-kumo-control"
};

const ORDER: State[] = [
  "captive",
  "abandoned",
  "suspect",
  "drifted",
  "watching",
  "approved",
  "releasing",
  "unknown",
  "healthy",
  "kept",
  "released"
];

/** Most urgent first, then by hostname. A new array. */
export function sortHostnames<T extends { hostname: string; state: State }>(
  rows: readonly T[]
): T[] {
  return [...rows].sort(
    (a, b) =>
      ORDER.indexOf(a.state) - ORDER.indexOf(b.state) ||
      a.hostname.localeCompare(b.hostname)
  );
}

export function relativeTime(at: number | null, now: number): string {
  if (at === null) return "never";
  const ms = now - at;
  if (ms < 60_000) return "just now";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/**
 * A chat message's time from the server's `created_at` stamp (src/ai/gate.ts,
 * src/server.ts), so an old answer next to newer data reads as old. Null
 * for a message without a usable stamp.
 */
export function messageTime(
  metadata: unknown,
  now: number
): { label: string; title: string } | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const at = (metadata as { created_at?: unknown }).created_at;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  return { label: relativeTime(at, now), title: new Date(at).toLocaleString() };
}

export function sweepLine(sweep: AgentSweep | null): string {
  if (sweep === null) return "No sweep yet";
  if (sweep.status === "halted")
    return `Sweep ${sweep.id}: halted (${sweep.halted_reason ?? "no reason"})`;
  if (sweep.status === "finished")
    return `Sweep ${sweep.id}: finished, ${sweep.checked} of ${sweep.total} checked`;
  return `Sweep ${sweep.id}: checked ${sweep.checked} of ${sweep.total}`;
}

type ListFn<T> = (p: {
  limit: number;
  cursor?: string;
}) => Promise<{ data: { items: T[]; next_cursor: string | null } }>;

/** Every row, page by page (the quota is 200; 5 pages of 100 is a hard stop). */
export async function allHostnames<T>(list: ListFn<T>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await list({ limit: 100, ...(cursor ? { cursor } : {}) });
    out.push(...r.data.items);
    if (r.data.next_cursor === null) break;
    cursor = r.data.next_cursor;
  }
  return out;
}
