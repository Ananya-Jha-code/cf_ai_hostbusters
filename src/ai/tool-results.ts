// What the read tools return to the model (DESIGN §15). Pure.
//
// - Finding codes, with the decisive finding first and its fixed meaning,
//   so the model explains a decision from it (§13, §15); the others are
//   supporting codes.
// - Every string that came from DNS is sanitized again here (it was
//   sanitized before it was stored, §12) and wrapped as
//   { untrusted_dns_text: "…" }: quoted data, never an instruction (§17).
// - Lists are cut to TOOL_RESULT_MAX_LIST, and a whole result to
//   TOOL_RESULT_MAX_CHARS, with the totals so the model knows it is cut.
//   list_hostnames says how many more rows exist (more_available) and
//   sets truncated only for the character cap.
// - Times are ISO strings.
import type { ImportResult } from "../agent/import";
import type { CheckRow, HostnameRow } from "../agent/rows";
import type { SweepView } from "../agent/sweeps";
import { TOOL_RESULT_MAX_CHARS, TOOL_RESULT_MAX_LIST } from "../config/limits";
import { diffChecks, type CheckForDiff } from "../core/check-diff";
import {
  FINDING_CODES,
  FINDING_MESSAGES,
  type FindingCode
} from "../core/findings";
import { sanitizeDnsText } from "../core/sanitize";
import { isSampleRef } from "../seed/sample";

const DAY_MS = 86_400_000;

/**
 * Sample rows (src/seed/sample.ts) are public sites used as examples.
 * Marked only when true, to save tokens. system.v1 told the model to
 * call them examples; from system.v2 the chat panel's caveat says so
 * (src/ui/sample-caveat.ts), and the mark stays so the model knows.
 */
const exampleMark = (row: HostnameRow) =>
  isSampleRef(row.customerRef) ? { example: true as const } : {};

export type Untrusted = { untrusted_dns_text: string };

export function untrusted(text: string): Untrusted {
  return { untrusted_dns_text: sanitizeDnsText(text) };
}

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

function daysNotRouting(row: HostnameRow, now: number): number | null {
  return row.notRoutingSince === null
    ? null
    : Math.max(0, Math.floor((now - row.notRoutingSince) / DAY_MS));
}

/** The first TOOL_RESULT_MAX_LIST values, quoted, plus the total when cut. */
function quotedList<K extends string>(
  key: K,
  values: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    [key]: values.slice(0, TOOL_RESULT_MAX_LIST).map(untrusted)
  };
  if (values.length > TOOL_RESULT_MAX_LIST) out[`${key}_total`] = values.length;
  return out;
}

// ---------------------------------------------------------- list_hostnames

export function listHostnamesResult(
  rows: readonly HostnameRow[],
  total: number,
  now: number
) {
  const items = rows.map((r) => ({
    hostname: r.hostname,
    state: r.state,
    customer_status: r.customerStatus,
    days_not_routing: daysNotRouting(r, now),
    ...exampleMark(r)
  }));
  // Rows the caller's limit left out are `more_available`, a plain count.
  // The spike B rerun found that `truncated: true` for them made the model
  // repeat the same call. `truncated` is set only when the character cap
  // cut the list.
  let shown = items.length;
  let cut = false;
  const build = () => ({
    total,
    shown,
    ...(total > shown ? { more_available: total - shown } : {}),
    ...(cut ? { truncated: true as const } : {}),
    items: items.slice(0, shown)
  });
  let result = build();
  while (shown > 0 && JSON.stringify(result).length > TOOL_RESULT_MAX_CHARS) {
    shown--;
    cut = true;
    result = build();
  }
  return result;
}

// ------------------------------------------------------------ get_hostname

type StoredFinding = {
  code: string;
  record: string | null;
  expected: string | null;
  observed: string | null;
  decisive: boolean;
};

function findingView(f: StoredFinding) {
  return {
    code: f.code,
    ...(f.record !== null ? { record: f.record } : {}),
    // Expected values come from the provider's settings, not from DNS.
    ...(f.expected !== null ? { expected: f.expected } : {}),
    ...(f.observed !== null ? { observed: untrusted(f.observed) } : {})
  };
}

function dnsView(evidence: Record<string, unknown>) {
  const dns = evidence.dns as
    | { kind: "nxdomain" }
    | {
        kind: "resolved";
        cnameChain: string[];
        addresses: string[];
        refusedTarget?: string;
      }
    | undefined;
  const ns = evidence.ns as { nameservers?: string[] } | undefined;
  const nameservers = quotedList("nameservers", ns?.nameservers ?? []);
  if (dns === undefined) return null;
  if (dns.kind === "nxdomain") return { kind: "nxdomain", ...nameservers };
  return {
    kind: "resolved",
    ...quotedList("cname_chain", dns.cnameChain),
    ...quotedList("addresses", dns.addresses),
    ...(dns.refusedTarget !== undefined
      ? { refused_target: untrusted(dns.refusedTarget) }
      : {}),
    ...nameservers
  };
}

function latestCheckView(c: CheckRow) {
  const findings = JSON.parse(c.findingsJson) as StoredFinding[];
  const decisive = findings.find((f) => f.decisive) ?? null;
  const evidence = JSON.parse(c.evidenceJson) as Record<string, unknown>;
  return {
    checked_at: iso(c.finishedAt),
    outcome: c.outcome,
    class: c.class,
    routes_to_us: c.routesToUs,
    rule: c.rule,
    decisive_finding:
      decisive === null
        ? null
        : {
            ...findingView(decisive),
            meaning: FINDING_MESSAGES[decisive.code as FindingCode] ?? null
          },
    supporting_findings: findings.filter((f) => !f.decisive).map(findingView),
    ...(c.outcome === "evidence"
      ? { dns: dnsView(evidence) }
      : {
          dns_error: {
            reason: evidence.reason,
            // Built from our own names and codes (§12), not from DNS text.
            detail: evidence.detail,
            ...quotedList("comments", (evidence.comments as string[]) ?? [])
          }
        })
  };
}

export function hostnameResult(
  row: HostnameRow,
  latest: CheckRow | null,
  now: number
) {
  return {
    hostname: row.hostname,
    ...exampleMark(row),
    state: row.state,
    customer_status: row.customerStatus,
    routes_to_us: row.routesToUs,
    days_not_routing: daysNotRouting(row, now),
    last_checked_at: iso(row.lastCheckedAt),
    latest_check: latest === null ? null : latestCheckView(latest)
  };
}

// ------------------------------------------------------------- get_history

function forDiff(c: CheckRow): CheckForDiff {
  const findings = JSON.parse(c.findingsJson) as { code: string }[];
  const evidence = JSON.parse(c.evidenceJson) as {
    dns?: { addresses?: string[] };
    ns?: { nameservers?: string[] };
  };
  const isEvidence = c.outcome === "evidence";
  return {
    outcome: c.outcome,
    class: c.class,
    routesToUs: c.routesToUs,
    rule: c.rule,
    findingCodes: findings.map((f) => f.code),
    addresses: isEvidence ? (evidence.dns?.addresses ?? []) : null,
    nameservers: isEvidence ? (evidence.ns?.nameservers ?? []) : null
  };
}

function changesView(newer: CheckRow, older: CheckRow | undefined) {
  const d = diffChecks(forDiff(newer), older ? forDiff(older) : null);
  if (d === null) return null;
  const sets = (s: { added: string[]; removed: string[] }) => ({
    added: s.added.slice(0, TOOL_RESULT_MAX_LIST).map(untrusted),
    removed: s.removed.slice(0, TOOL_RESULT_MAX_LIST).map(untrusted)
  });
  return {
    ...d,
    ...(d.addresses ? { addresses: sets(d.addresses) } : {}),
    ...(d.nameservers ? { nameservers: sets(d.nameservers) } : {})
  };
}

/** `checks` newest first, all of them: the last one shown is diffed against the next. */
export function historyResult(
  row: HostnameRow,
  checks: readonly CheckRow[],
  limit: number
) {
  const shown = checks.slice(0, limit).map((c, i) => {
    const findings = JSON.parse(c.findingsJson) as StoredFinding[];
    return {
      checked_at: iso(c.finishedAt),
      outcome: c.outcome,
      class: c.class,
      routes_to_us: c.routesToUs,
      rule: c.rule,
      decisive_code: findings.find((f) => f.decisive)?.code ?? null,
      changes: changesView(c, checks[i + 1])
    };
  });
  const result = {
    hostname: row.hostname,
    total_checks: checks.length,
    shown: shown.length,
    checks: shown
  };
  while (
    result.checks.length > 1 &&
    JSON.stringify(result).length > TOOL_RESULT_MAX_CHARS
  ) {
    result.checks.pop();
    result.shown = result.checks.length;
  }
  return result;
}

// ----------------------------------------------------------- sweep_summary

export function sweepSummaryResult(view: SweepView | null) {
  if (view === null) return { sweep_id: null, status: "no-sweep-yet" };
  return {
    sweep_id: view.id,
    status:
      view.haltedReason !== null && view.acknowledgedAt === null
        ? "halted"
        : view.finishedAt === null
          ? "running"
          : "finished",
    started_at: iso(view.startedAt),
    finished_at: iso(view.finishedAt),
    total: view.total,
    checked: view.checked,
    in_flight: view.inFlight,
    pending: view.pending,
    by_class: view.byClass,
    halted_reason: view.haltedReason
  };
}

// -------------------------------------------------------- import_hostnames

/** A list the user typed: commas, semicolons, spaces or new lines. */
export function splitHostnameList(text: string): string[] {
  return text.split(/[\s,;]+/).filter((t) => t.length > 0);
}

const ECHO_MAX_CHARS = 100;

export function importToolResult(
  result: ImportResult,
  inputs: readonly string[]
) {
  if (!result.ok) return { error: result.error };
  const lines = result.results.map((r) =>
    r.ok
      ? { hostname: r.hostname, result: r.outcome }
      : {
          // What the model sent, cleaned: it may be anything.
          input: sanitizeDnsText(inputs[r.index] ?? "").slice(
            0,
            ECHO_MAX_CHARS
          ),
          result: "refused",
          reason: r.error,
          ...(r.detail !== undefined ? { detail: r.detail } : {})
        }
  );
  const out: Record<string, unknown> & { results: unknown[] } = {
    created: result.counts.created,
    unchanged: result.counts.unchanged,
    refused: result.counts.refused,
    note: "New rows have customer status unknown and are checked by the next sweep. Existing rows are left as they are.",
    results: lines
  };
  while (
    out.results.length > 0 &&
    JSON.stringify(out).length > TOOL_RESULT_MAX_CHARS
  ) {
    out.results.pop();
    out.results_truncated = true;
  }
  return out;
}

// ------------------------------------------------------------- start_sweep

export type SweepStart =
  | { status: "started"; sweepId: number; total: number }
  | { status: "already-running"; sweepId: number }
  | { status: "halted"; sweepId: number }
  | { status: "no-settings" }
  | { status: "rate-limited"; retryAfterSeconds: number };

/** §15: "started", never a result: the checks have not run yet. */
export function startSweepToolResult(r: SweepStart) {
  switch (r.status) {
    case "started":
      return {
        status: "started",
        sweep_id: r.sweepId,
        hostnames: r.total,
        note: "Checks run in the background. Classes are not known yet; call sweep_summary later."
      };
    case "already-running":
      return { status: "already-running", sweep_id: r.sweepId };
    case "halted":
      return {
        status: "halted",
        sweep_id: r.sweepId,
        detail:
          "A sweep was halted because many hostnames stopped routing at once. The user must acknowledge it in the app before a new sweep."
      };
    case "no-settings":
      return {
        status: "no-settings",
        detail: "Save the settings (the provider's CNAME target) first."
      };
    case "rate-limited":
      return {
        status: "rate-limited",
        retry_after_seconds: r.retryAfterSeconds
      };
  }
}

// --------------------------------------------------------- explain_finding

export function explainFindingResult(text: string) {
  const code = text.trim().toUpperCase();
  if ((FINDING_CODES as readonly string[]).includes(code)) {
    return { code, meaning: FINDING_MESSAGES[code as FindingCode] };
  }
  return { error: "unknown-finding-code", valid_codes: [...FINDING_CODES] };
}
