// DESIGN §6. The only function that assigns a class (§16.1). Pure: no I/O,
// no clock; the caller passes `now`. Times are epoch milliseconds; storage
// format is converted at the edge.

export type CustomerStatus = "active" | "churned" | "unknown";
export type RoutesToUs = "yes" | "no" | "cannot_tell";
export type HostnameClass =
  | "healthy"
  | "watching"
  | "drifted"
  | "suspect"
  | "abandoned"
  | "captive";

/** Unknown customer, not routing for this long or more: `suspect` (§6). */
export const SUSPECT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function classify(
  customerStatus: CustomerStatus,
  routesToUs: RoutesToUs,
  notRoutingSince: number | null,
  now: number
): HostnameClass {
  // Checked first: the branches below use ===/!== on routesToUs, so a bad
  // value would otherwise fall through to a class (for a churned customer,
  // the releasable `abandoned`).
  assertRoutesToUs(routesToUs);

  switch (customerStatus) {
    case "active":
      // §16.3: an active customer's hostname is never releasable.
      return routesToUs === "no" ? "drifted" : "healthy";

    case "churned":
      return routesToUs === "yes" ? "captive" : "abandoned";

    case "unknown":
      if (routesToUs !== "no") return "healthy";
      // "no" with no timestamp is inconsistent data. Fail safe: `watching`
      // is not releasable, and the next recordCheck repairs the timestamp.
      if (notRoutingSince === null) return "watching";
      return now - notRoutingSince >= SUSPECT_AFTER_MS ? "suspect" : "watching";

    default:
      // Unreachable for typed callers. Guards against unchecked values at
      // run time: throwing is safer than returning no class.
      return assertNever("customer status", customerStatus);
  }
}

function assertRoutesToUs(value: RoutesToUs): void {
  switch (value) {
    case "yes":
    case "no":
    case "cannot_tell":
      return;
    default:
      assertNever("routesToUs", value);
  }
}

function assertNever(what: string, value: never): never {
  throw new Error(`classify: unexpected ${what} ${JSON.stringify(value)}`);
}
