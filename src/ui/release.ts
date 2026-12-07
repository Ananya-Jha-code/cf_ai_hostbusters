// The drawer's release status and controls (DESIGN §7, §14). Pure.
// In manual mode nothing claims an upstream removal happened (§8).
import { KEEP_DAYS, RELEASE_MAX_FAILED_ATTEMPTS } from "../config/limits";
import { isReleasable } from "../core/release";
import type { State } from "../core/transition";

export interface ReleaseRow {
  state: State;
  release_after: number | null;
  kept_until: number | null;
  release_failures: number;
  latest_check: { outcome: "evidence" | "dns_error" } | null;
}

export interface ReleaseSettings {
  demo_mode: boolean;
  simulated: boolean;
}

/** "1 min 30 s", "1 h 5 min", "7 d 3 h": the two largest units. */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const units: [number, string][] = [
    [Math.floor(s / 86_400), "d"],
    [Math.floor(s / 3600) % 24, "h"],
    [Math.floor(s / 60) % 60, "min"],
    [s % 60, "s"]
  ];
  const first = units.findIndex(([n]) => n > 0);
  if (first < 0) return "0 s";
  return units
    .slice(first, first + 2)
    .filter(([n], i) => i === 0 || n > 0)
    .map(([n, u]) => `${n} ${u}`)
    .join(" ");
}

/** Lines under the state badge, and whether to label the timing as demo. */
export function releaseStatus(
  row: ReleaseRow,
  now: number,
  settings: ReleaseSettings | null
): { lines: string[]; demo: boolean } {
  const lines: string[] = [];
  let demo = false;
  if (row.state === "approved" && row.release_after !== null) {
    demo = settings?.demo_mode === true;
    if (now < row.release_after) {
      lines.push(
        `Release in ${countdown(row.release_after - now)}, after a fresh check.`
      );
    } else if (row.latest_check?.outcome === "dns_error") {
      // §14: a final check that could not read DNS leaves the row approved.
      lines.push("Waiting: final check couldn't read DNS, retrying");
    } else {
      lines.push("Grace period over: re-checking before release.");
    }
    if (row.release_failures > 0) {
      const n = row.release_failures;
      lines.push(
        `${n} failed release attempt${n === 1 ? "" : "s"} in a row. At ${RELEASE_MAX_FAILED_ATTEMPTS} the approval is cancelled.`
      );
    }
  } else if (row.state === "releasing") {
    lines.push(
      settings?.simulated === false
        ? "Releasing: removing it from the inventory."
        : "Releasing: removing it from HostBusters' own list."
    );
  } else if (row.state === "released") {
    lines.push(
      settings?.simulated === true
        ? "Simulated: released in HostBusters' own records only. Nothing was removed upstream."
        : "Released."
    );
  } else if (row.state === "kept" && row.kept_until !== null) {
    lines.push(
      `Kept: reviewed again on ${new Date(row.kept_until).toISOString().slice(0, 10)}.`
    );
  }
  return { lines, demo };
}

/**
 * Why Approve is unavailable: null when it may be clicked, "hidden" when
 * the state has no Approve at all, otherwise the reason shown.
 */
export function approveBlocked(state: State, halted: boolean): string | null {
  if (state === "drifted")
    return "A drifted hostname is never released: its customer is active.";
  if (!isReleasable(state)) return "hidden";
  if (halted)
    return "Approvals are paused until the halted sweep is acknowledged.";
  return null;
}

/** The Keep field: a whole number of days, 1 to 365, or null. */
export function parseKeepDays(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= KEEP_DAYS.min && n <= KEEP_DAYS.max ? n : null;
}
