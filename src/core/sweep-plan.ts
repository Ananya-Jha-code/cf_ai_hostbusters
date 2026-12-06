// Pure sweep helpers (DESIGN §14 Sweeps).

import { CHECK_CONCURRENCY } from "../config/limits";
import type { HostnameClass } from "./classify";
import type { State } from "./transition";

export type ItemOutcome = "evidence" | "dns_error" | "skipped";

export interface ItemHost {
  state: State;
  /** The newest check for the hostname, if any. */
  latestCheck: {
    generation: number;
    outcome: "evidence" | "dns_error";
    class: HostnameClass | null;
  } | null;
}

export type ItemResolution =
  | { kind: "done"; outcome: ItemOutcome; class: HostnameClass | null }
  | { kind: "waiting" };

/** States a sweep does not check (§14), and a row that became one is skipped. */
export const NOT_SWEPT: readonly State[] = ["kept", "releasing", "released"];

/**
 * An in-flight item is done once any check for its hostname exists at the
 * item's generation or later: the sweep needs each hostname checked after
 * it started, and a newer check (a user's, a retry's) does that. A row that
 * became kept, releasing or released, or is gone, is skipped.
 */
export function resolveInFlightItem(
  item: { generation: number },
  host: ItemHost | null
): ItemResolution {
  if (host === null) return { kind: "done", outcome: "skipped", class: null };
  const check = host.latestCheck;
  if (check !== null && check.generation >= item.generation) {
    return { kind: "done", outcome: check.outcome, class: check.class };
  }
  if (NOT_SWEPT.includes(host.state))
    return { kind: "done", outcome: "skipped", class: null };
  return { kind: "waiting" };
}

/** How many more checks to start, keeping at most CHECK_CONCURRENCY in flight. */
export function slotsToFill(
  inFlight: number,
  pending: number,
  limit: number = CHECK_CONCURRENCY
): number {
  return Math.max(0, Math.min(limit - inFlight, pending));
}

const CLASSES: readonly HostnameClass[] = [
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive"
];

export type SweepCounts = Record<
  HostnameClass | "dns_error" | "skipped",
  number
>;

/** by_class_json for a sweep: every class, DNS errors and skipped items, with zeros. */
export function summarizeSweep(
  items: readonly { outcome: ItemOutcome; class: HostnameClass | null }[]
): SweepCounts {
  const counts = Object.fromEntries(
    [...CLASSES, "dns_error", "skipped"].map((k) => [k, 0])
  ) as SweepCounts;
  for (const item of items) {
    if (item.outcome === "evidence" && item.class !== null)
      counts[item.class]++;
    else if (item.outcome === "dns_error") counts.dns_error++;
    else if (item.outcome === "skipped") counts.skipped++;
  }
  return counts;
}
