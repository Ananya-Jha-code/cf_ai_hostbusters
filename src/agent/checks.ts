// Recording a check (DESIGN §14). CheckWorkflow only collects evidence;
// classification happens here, inside the recording transaction, against
// the row and settings as stored at that moment. So the class always uses
// current inputs, and the generation guard only has to vouch for the
// evidence (that it was collected for the check now current).
//
// recordCheck, in one transaction:
//   1. generation guard: the row exists, is not released, and is on this
//      generation; otherwise "stale" and nothing is written
//   2. evaluate() (evidence) or dnsErrorFindings() (DNS error), pure
//   3. insert the check; a duplicate returns "duplicate" and nothing else
//      happens
//   4. set the check fields (routes_to_us, not_routing_since, DNS error
//      count, last_checked_at)
//   5. evidence only: apply the transition with the check id; a DNS error
//      never changes state (§13)
//   6. prune old checks (newest 30 unreferenced, every referenced one)

import { z } from "zod";
import { CHECK_STUCK_AFTER_MS } from "../config/limits";
import { routingFlipped } from "../core/breaker";
import { selectStuckChecks } from "../core/check-plan";
import { CLOUDFLARE_RANGES } from "../core/cloudflare-ranges";
import { dnsErrorFindings, evaluate } from "../core/findings";
import type { State } from "../core/transition";
import type { CollectResult } from "../dns/evidence";
import type { Db } from "./db";
import { noteRoutingFlipWithin } from "./sweeps";
import {
  applyTransitionWithin,
  getHostname,
  getSettings,
  insertCheck,
  latestEvidenceCheck,
  pruneChecks,
  setCheckFields
} from "./repo";

export interface CheckRecordInput {
  hostnameId: number;
  generation: number;
  sweepId: number | null;
  startedAt: number;
  finishedAt: number;
  collected: CollectResult;
}

export type RecordOutcome =
  | {
      status: "recorded";
      checkId: number;
      outcome: "evidence" | "dns_error";
      state: State;
      /** Whether the state changed. */
      changed: boolean;
      consecutiveDnsErrors: number;
    }
  | { status: "stale" | "duplicate" | "no-settings" };

/** States a recorded check never moves: a release in flight, or a keep (§7). */
const STATE_UNTOUCHED_BY_CHECKS: readonly State[] = ["kept", "releasing"];

export function recordCheck(
  db: Db,
  input: CheckRecordInput,
  now: number
): RecordOutcome {
  return db.transaction(() => recordCheckWithin(db, input, now));
}

export function recordCheckWithin(
  db: Db,
  input: CheckRecordInput,
  now: number,
  /** The event reason for a state change; ReleaseWorkflow's final check says so. */
  reason = "check"
): RecordOutcome {
  // 1. The evidence must belong to the check now current.
  const row = getHostname(db, input.hostnameId);
  if (
    row === null ||
    row.state === "released" ||
    row.generation !== input.generation
  ) {
    return { status: "stale" };
  }
  const settings = getSettings(db);
  if (settings === null) return { status: "no-settings" };

  // 2. Classify against the row as stored now.
  const { collected } = input;
  let checkRow: Parameters<typeof insertCheck>[1];
  let fields: Parameters<typeof setCheckFields>[3];
  let nextClass: State | null = null;

  if (collected.kind === "evidence") {
    const previous = latestEvidenceCheck(db, row.id);
    const evaluation = evaluate({
      settings: {
        saasTarget: settings.saasTarget,
        apexIps: settings.apexIps,
        cloudflareRanges: CLOUDFLARE_RANGES
      },
      customerStatus: row.customerStatus,
      notRoutingSince: row.notRoutingSince,
      dns: collected.dns,
      nameservers: collected.ns.nameservers,
      previousNameservers:
        previous === null ? null : storedNameservers(previous.evidenceJson),
      now
    });
    nextClass = evaluation.class;
    checkRow = {
      hostnameId: row.id,
      generation: row.generation,
      sweepId: input.sweepId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      outcome: "evidence",
      class: evaluation.class,
      routesToUs: evaluation.routesToUs,
      rule: evaluation.rule,
      evidenceJson: JSON.stringify({
        dns: collected.dns,
        ns: collected.ns,
        lookups: collected.lookups
      }),
      findingsJson: JSON.stringify(evaluation.findings)
    };
    fields = {
      routesToUs: evaluation.routesToUs,
      notRoutingSince: evaluation.notRoutingSince,
      consecutiveDnsErrors: 0,
      lastCheckedAt: now
    };
  } else {
    const errors = row.consecutiveDnsErrors + 1;
    checkRow = {
      hostnameId: row.id,
      generation: row.generation,
      sweepId: input.sweepId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      outcome: "dns_error",
      class: null,
      routesToUs: null,
      rule: null,
      evidenceJson: JSON.stringify({
        reason: collected.reason,
        detail: collected.detail,
        comments: collected.comments,
        lookups: collected.lookups
      }),
      findingsJson: JSON.stringify(dnsErrorFindings(errors))
    };
    // §13: the previous routing answer and state are kept.
    fields = {
      routesToUs: row.routesToUs,
      notRoutingSince: row.notRoutingSince,
      consecutiveDnsErrors: errors,
      lastCheckedAt: now
    };
  }

  // 3. At most one check per generation; a duplicate changes nothing.
  const checkId = insertCheck(db, checkRow);
  if (checkId === null) return { status: "duplicate" };

  // 4. Same transaction, same generation as the guard above.
  if (!setCheckFields(db, row.id, row.generation, fields, now)) {
    throw new Error("check fields: generation changed inside the transaction");
  }

  // 5. Only transition() changes state (§16.1).
  let state: State = row.state;
  let changed = false;
  if (nextClass !== null) {
    const result = applyTransitionWithin(db, row.id, nextClass, "system", row, {
      now,
      reason,
      checkId
    });
    if (result.ok) {
      state = result.row.state;
      changed = !result.noop;
    } else if (!(
      result.error === "invalid-transition" &&
      STATE_UNTOUCHED_BY_CHECKS.includes(row.state)
    )) {
      // Anything else means the rules and the caller disagree; roll back.
      throw new Error(
        `check transition failed: ${result.error}: ${result.detail}`
      );
    }
  }

  // §14 circuit breaker: a check for a sweep's item that moved routing
  // from yes to no counts toward halting that sweep, in this transaction.
  if (
    input.sweepId !== null &&
    routingFlipped(row.routesToUs, checkRow.routesToUs)
  ) {
    noteRoutingFlipWithin(db, input.sweepId, row.id, now);
  }

  // 6.
  pruneChecks(db, row.id);

  return {
    status: "recorded",
    checkId,
    outcome: checkRow.outcome,
    state,
    changed,
    consecutiveDnsErrors: fields.consecutiveDnsErrors
  };
}

const StoredEvidence = z.object({
  ns: z.object({ nameservers: z.array(z.string()) })
});

/** Nameservers from a stored evidence check, for NS_CHANGED. */
function storedNameservers(evidenceJson: string): string[] | null {
  try {
    return StoredEvidence.parse(JSON.parse(evidenceJson)).ns.nameservers;
  } catch {
    return null;
  }
}

/** What CheckWorkflow's load step needs. Null: nothing to do for this run. */
export function getCheckInputs(
  db: Db,
  hostnameId: number,
  generation: number
): { hostname: string } | null {
  const row = getHostname(db, hostnameId);
  if (row === null || row.state === "released" || row.generation !== generation)
    return null;
  return { hostname: row.hostname };
}

/** §14 reconcile: checks requested over 5 minutes ago with no check row for their generation. */
export function findStuckChecks(
  db: Db,
  now: number
): { id: number; generation: number }[] {
  const rows = db.exec<{
    id: number;
    generation: number;
    state: State;
    check_requested_at: number | null;
    has_check: number;
  }>(
    `SELECT h.id, h.generation, h.state, h.check_requested_at,
            EXISTS (SELECT 1 FROM checks c WHERE c.hostname_id = h.id AND c.generation = h.generation) AS has_check
       FROM hostnames h
      WHERE h.state NOT IN ('releasing', 'released')
        AND h.check_requested_at IS NOT NULL
        AND h.check_requested_at < ?`,
    now - CHECK_STUCK_AFTER_MS
  );
  return selectStuckChecks(
    rows.map((r) => ({
      id: r.id,
      generation: r.generation,
      state: r.state,
      checkRequestedAt: r.check_requested_at,
      hasCheckForGeneration: r.has_check === 1
    })),
    now
  );
}
