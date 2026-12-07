// Pure helpers for checks (DESIGN §14).

import { CHECK_STUCK_AFTER_MS, DNS_ERROR_RETRY_MS } from "../config/limits";
import type { State } from "./transition";

/** Workflows instance ids: at most 100 characters, this pattern. */
const INSTANCE_ID = /^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/;
const MAX_INSTANCE_ID = 100;

/**
 * `${visitorId}-${hostnameId}-g${generation}` (§14). Instance ids are global
 * per Workflow binding, so the visitor prefix keeps visitors apart; the
 * generation makes every requested check a new id. Throws if the result is
 * not a valid Workflows id.
 */
export function checkInstanceId(
  visitorId: string,
  hostnameId: number,
  generation: number
): string {
  return instanceId(visitorId, `${hostnameId}`, hostnameId, generation);
}

/**
 * `${visitorId}-r${hostnameId}-g${generation}` (§14): a ReleaseWorkflow
 * attempt. Its `prepare` step bumps the generation, so each attempt after
 * a failure has a new id, while two starts of the same attempt collide.
 */
export function releaseInstanceId(
  visitorId: string,
  hostnameId: number,
  generation: number
): string {
  return instanceId(visitorId, `r${hostnameId}`, hostnameId, generation);
}

function instanceId(
  visitorId: string,
  middle: string,
  hostnameId: number,
  generation: number
): string {
  for (const n of [hostnameId, generation]) {
    if (!Number.isSafeInteger(n) || n < 0)
      throw new Error("ids must be non-negative integers");
  }
  const id = `${visitorId}-${middle}-g${generation}`;
  if (
    visitorId === "" ||
    !INSTANCE_ID.test(id) ||
    id.length > MAX_INSTANCE_ID
  ) {
    throw new Error("not a valid Workflows instance id");
  }
  return id;
}

/** §14: retry after a DNS error at 1 m, 5 m, 15 m; then the normal cadence. */
export function dnsErrorRetryDelayMs(consecutiveErrors: number): number | null {
  if (consecutiveErrors < 1) return null;
  return DNS_ERROR_RETRY_MS[consecutiveErrors - 1] ?? null;
}

export interface StuckCandidate {
  id: number;
  generation: number;
  state: State;
  checkRequestedAt: number | null;
  /** Whether a check row exists for the row's current generation. */
  hasCheckForGeneration: boolean;
}

/**
 * §14 reconcile: a check requested more than 5 minutes ago with no check
 * row for its generation. The caller requests a new generation, so the
 * stuck run's late write is rejected. A release in flight owns its row.
 */
export function selectStuckChecks(
  rows: readonly StuckCandidate[],
  now: number
): { id: number; generation: number }[] {
  return rows
    .filter(
      (r) =>
        r.state !== "releasing" &&
        r.state !== "released" &&
        r.checkRequestedAt !== null &&
        now - r.checkRequestedAt > CHECK_STUCK_AFTER_MS &&
        !r.hasCheckForGeneration
    )
    .map((r) => ({ id: r.id, generation: r.generation }));
}
