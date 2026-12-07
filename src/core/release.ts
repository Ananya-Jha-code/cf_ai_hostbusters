// DESIGN §7 and §14: grace periods, the Keep review date, and the cap on
// failed release attempts. Pure.

import {
  DEMO_GRACE_MS,
  KEEP_DAYS,
  RELEASE_MAX_FAILED_ATTEMPTS
} from "../config/limits";
import type { Settings } from "./settings";

const DAY_MS = 86_400_000;

export type ReleasableClass = "suspect" | "abandoned" | "captive";

/** §7: the releasable classes. `drifted` is never one (§16.3). */
export function isReleasable(state: string): state is ReleasableClass {
  return state === "suspect" || state === "abandoned" || state === "captive";
}

export type GraceSettings = Pick<
  Settings,
  "graceDaysAbandoned" | "graceDaysCaptive" | "demoMode"
>;

/** §14: 7 days (setting) for abandoned and suspect, 1 day for captive; 60 s in demo mode. */
export function graceMs(
  settings: GraceSettings,
  from: ReleasableClass
): number {
  if (settings.demoMode) return DEMO_GRACE_MS;
  const days =
    from === "captive"
      ? settings.graceDaysCaptive
      : settings.graceDaysAbandoned;
  return days * DAY_MS;
}

/** `release_after` for an approval of a row in class `from`, made at `now`. */
export function releaseAfter(
  now: number,
  settings: GraceSettings,
  from: ReleasableClass
): number {
  return now + graceMs(settings, from);
}

export type KeptUntilResult =
  | { ok: true; keptUntil: number }
  | { ok: false; detail: string };

/** Keep: a review date a whole number of days ahead, 1 to 365. */
export function keptUntil(days: unknown, now: number): KeptUntilResult {
  if (
    typeof days !== "number" ||
    !Number.isInteger(days) ||
    days < KEEP_DAYS.min ||
    days > KEEP_DAYS.max
  ) {
    return {
      ok: false,
      detail: `days must be a whole number from ${KEEP_DAYS.min} to ${KEEP_DAYS.max}`
    };
  }
  return { ok: true, keptUntil: now + days * DAY_MS };
}

/**
 * After a release attempt failed (`failuresInARow` counts it): retry, or
 * at the cap cancel the approval back to `approved_from`
 * (`release-failed-repeatedly`), so a person has to approve again.
 */
export function afterReleaseFailure(
  failuresInARow: number
): "retry" | "cancel" {
  return failuresInARow >= RELEASE_MAX_FAILED_ATTEMPTS ? "cancel" : "retry";
}
