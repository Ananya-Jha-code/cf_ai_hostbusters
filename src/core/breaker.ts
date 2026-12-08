// DESIGN §14, circuit breaker. A sudden mass change far more likely means
// a wrong saas_target, a resolver problem or our own outage than a real
// mass departure, so a sweep where many rows stop routing to us halts. Pure.

import {
  CIRCUIT_BREAKER_MIN_ROWS,
  CIRCUIT_BREAKER_RATIO
} from "../config/limits";
import type { RoutesToUs } from "./classify";

/**
 * Whether a recorded check moved a row from routing to us to not. Only
 * yes to no counts. A row with no earlier answer (`before` null) does not
 * count, and a DNS error (`after` null) keeps the previous answer.
 */
export function routingFlipped(
  before: RoutesToUs | null,
  after: RoutesToUs | null
): boolean {
  return before === "yes" && after === "no";
}

/** At least CIRCUIT_BREAKER_MIN_ROWS flipped rows and at least CIRCUIT_BREAKER_RATIO of the sweep. */
export function breakerTripped(flipped: number, total: number): boolean {
  if (total <= 0) return false;
  return (
    flipped >= CIRCUIT_BREAKER_MIN_ROWS &&
    flipped / total >= CIRCUIT_BREAKER_RATIO
  );
}
