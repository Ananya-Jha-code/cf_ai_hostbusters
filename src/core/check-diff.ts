// GET /hostnames/{id}/checks returns each check with a diff against the
// one before it (DESIGN §11). Pure.

export interface CheckForDiff {
  outcome: "evidence" | "dns_error";
  class: string | null;
  routesToUs: string | null;
  rule: string | null;
  findingCodes: string[];
  /** Null for a DNS error: nothing to compare. */
  addresses: string[] | null;
  nameservers: string[] | null;
}

type Change<T> = { from: T; to: T };

export interface CheckDiff {
  outcome?: Change<string>;
  class?: Change<string | null>;
  routes_to_us?: Change<string | null>;
  rule?: Change<string | null>;
  findings_added: string[];
  findings_removed: string[];
  addresses?: { added: string[]; removed: string[] };
  nameservers?: { added: string[]; removed: string[] };
}

export function diffChecks(
  newer: CheckForDiff,
  older: CheckForDiff | null
): CheckDiff | null {
  if (older === null) return null;
  const diff: CheckDiff = {
    findings_added: newer.findingCodes.filter(
      (c) => !older.findingCodes.includes(c)
    ),
    findings_removed: older.findingCodes.filter(
      (c) => !newer.findingCodes.includes(c)
    )
  };
  if (newer.outcome !== older.outcome)
    diff.outcome = { from: older.outcome, to: newer.outcome };
  if (newer.class !== older.class)
    diff.class = { from: older.class, to: newer.class };
  if (newer.routesToUs !== older.routesToUs)
    diff.routes_to_us = { from: older.routesToUs, to: newer.routesToUs };
  if (newer.rule !== older.rule)
    diff.rule = { from: older.rule, to: newer.rule };
  const sets = (a: string[] | null, b: string[] | null) => {
    if (a === null || b === null) return undefined;
    const added = a.filter((x) => !b.includes(x));
    const removed = b.filter((x) => !a.includes(x));
    return added.length + removed.length > 0 ? { added, removed } : undefined;
  };
  const addresses = sets(newer.addresses, older.addresses);
  if (addresses) diff.addresses = addresses;
  const nameservers = sets(newer.nameservers, older.nameservers);
  if (nameservers) diff.nameservers = nameservers;
  return diff;
}
