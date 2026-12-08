// ReleaseWorkflow's side of the agent (DESIGN §14). The workflow collects
// the final evidence; everything that reads or writes a row happens here,
// in the agent's transactions, and every state change goes through
// transition() (§16.1).
//
// Each function is safe to call twice for the same attempt (a workflow
// step can run again after its RPC succeeded):
//   prepareRelease      a second call at generation + 1 returns the same
//                       decision and writes nothing
//   recordFinalCheck    one check per generation; a second call finds the
//                       row releasing (or the check a duplicate) and
//                       returns the first call's outcome
//   releaseUpstream     the adapter returns already_gone the second time
//   confirmGoneUpstream read only
//   recordRelease       compare-and-set on releasing at this generation; a
//                       second call finds the row released and writes nothing
//   recordReleaseFailure the same compare-and-set on releasing

import { RELEASING_STUCK_AFTER_MS } from "../config/limits";
import { afterReleaseFailure } from "../core/release";
import type { InventoryItem, Inventory } from "../inventory/types";
import { recordCheckWithin, type CheckRecordInput } from "./checks";
import type { Db } from "./db";
import { applyTransitionWithin, getHostname } from "./repo";
import type { HostnameRow } from "./rows";
import { haltedSweepId } from "./sweeps";

export type PrepareResult =
  | { status: "ready"; generation: number; hostname: string }
  | { status: "wait"; generation: number; reason: "not-due" | "halted" }
  | { status: "skip"; reason: "not-found" | "not-approved" | "stale" };

/**
 * §14 `prepare`. The row must be `approved` at `generation` (the attempt's).
 * The generation moves to `generation + 1`, the final check's, even when
 * the attempt then waits: a check still in flight at the old generation is
 * rejected when it records, and the next attempt gets a new instance id.
 * No `check_requested_at`: this is not a requested check, so the
 * stuck-check reconcile leaves it alone. Then: wait while a sweep is
 * halted or before `release_after`; otherwise ready.
 */
export function prepareRelease(
  db: Db,
  hostnameId: number,
  generation: number,
  now: number
): PrepareResult {
  return db.transaction((): PrepareResult => {
    const row = getHostname(db, hostnameId);
    if (row === null) return { status: "skip", reason: "not-found" };
    if (row.state !== "approved")
      return { status: "skip", reason: "not-approved" };
    const next = generation + 1;
    if (row.generation === generation) {
      const bumped = db.exec(
        `UPDATE hostnames SET generation = ?, updated_at = ?
          WHERE id = ? AND generation = ? AND state = 'approved' RETURNING id`,
        next,
        now,
        hostnameId,
        generation
      );
      if (bumped.length === 0) return { status: "skip", reason: "stale" };
    } else if (row.generation !== next) {
      // A newer attempt or check owns the row now.
      return { status: "skip", reason: "stale" };
    }
    if (haltedSweepId(db) !== null)
      return { status: "wait", generation: next, reason: "halted" };
    if (row.releaseAfter === null || row.releaseAfter > now)
      return { status: "wait", generation: next, reason: "not-due" };
    return { status: "ready", generation: next, hostname: row.hostname };
  });
}

export type FinalCheckResult =
  | { status: "releasing"; checkId: number }
  | { status: "cancelled"; checkId: number; state: string }
  | { status: "inconclusive"; checkId: number }
  | { status: "stale" | "duplicate" | "no-settings" };

/**
 * §14 `record-final`, one transaction: record the final check (classified
 * by recordCheck's rules, against the row and settings as stored now),
 * which cancels the approval if the class is no longer releasable; if the
 * row is still approved, `approved` to `releasing`, citing this check. A
 * DNS error proves nothing either way: the row stays approved and a later
 * attempt checks again.
 */
export function recordFinalCheck(
  db: Db,
  input: Omit<CheckRecordInput, "sweepId">,
  now: number
): FinalCheckResult {
  return db.transaction((): FinalCheckResult => {
    const before = getHostname(db, input.hostnameId);
    // A second call after the first moved the row on.
    if (
      before !== null &&
      before.state === "releasing" &&
      before.generation === input.generation
    ) {
      const checkId = checkAt(db, before.id, input.generation);
      if (checkId !== null) return { status: "releasing", checkId };
    }

    const r = recordCheckWithin(
      db,
      { ...input, sweepId: null },
      now,
      "final-check"
    );
    if (r.status !== "recorded") return { status: r.status };
    if (r.outcome === "dns_error")
      return { status: "inconclusive", checkId: r.checkId };
    if (r.state !== "approved")
      return { status: "cancelled", checkId: r.checkId, state: r.state };

    const row = getHostname(db, input.hostnameId) as HostnameRow;
    const t = applyTransitionWithin(
      db,
      row.id,
      "releasing",
      "system",
      expected(row),
      {
        now,
        reason: "final-check-passed",
        checkId: r.checkId
      }
    );
    // Rolls back the check too: the step runs again and decides afresh.
    if (!t.ok) throw new Error(`begin release: ${t.error}: ${t.detail}`);
    return { status: "releasing", checkId: r.checkId };
  });
}

/** The adapter's item for a row that is `releasing` at `generation`, or null. */
function releasingItem(
  db: Db,
  hostnameId: number,
  generation: number
): InventoryItem | null {
  const row = getHostname(db, hostnameId);
  if (
    row === null ||
    row.state !== "releasing" ||
    row.generation !== generation
  )
    return null;
  return { hostname: row.hostname, ref: row.inventoryRef ?? String(row.id) };
}

/** §14 `release`: the adapter removes the hostname upstream. */
export async function releaseUpstream(
  db: Db,
  inventory: Inventory,
  hostnameId: number,
  generation: number
): Promise<"released" | "already_gone" | "stale"> {
  const item = releasingItem(db, hostnameId, generation);
  if (item === null) return "stale";
  return inventory.release(item, generation);
}

/** §14 `verify`: whether the adapter confirms the hostname is gone; null if the attempt is stale. */
export async function confirmGoneUpstream(
  db: Db,
  inventory: Inventory,
  hostnameId: number,
  generation: number
): Promise<boolean | null> {
  const item = releasingItem(db, hostnameId, generation);
  if (item === null) return null;
  return inventory.confirmGone(item);
}

export type RecordReleaseResult =
  | { status: "released" }
  | { status: "already-recorded" | "stale" };

const RELEASE_REASON = {
  released: "released",
  already_gone: "already-gone",
  confirmed_gone: "confirmed-gone"
} as const;

/**
 * §14 `record`: `releasing` to `released`, citing the final check. Reason
 * `released`, `already-gone` when the adapter found it gone already (a
 * second delete, or an earlier attempt that removed it), or
 * `confirmed-gone` when reconcile confirmed a stuck release.
 */
export function recordRelease(
  db: Db,
  hostnameId: number,
  generation: number,
  upstream: keyof typeof RELEASE_REASON,
  now: number
): RecordReleaseResult {
  return db.transaction((): RecordReleaseResult => {
    const row = getHostname(db, hostnameId);
    if (row === null) return { status: "stale" };
    if (row.state === "released") return { status: "already-recorded" };
    if (row.state !== "releasing" || row.generation !== generation)
      return { status: "stale" };
    const checkId = checkAt(db, row.id, generation);
    if (checkId === null)
      throw new Error("record release: no final check at this generation");
    const t = applyTransitionWithin(
      db,
      row.id,
      "released",
      "system",
      expected(row),
      {
        now,
        reason: RELEASE_REASON[upstream],
        checkId
      }
    );
    if (!t.ok) throw new Error(`record release: ${t.error}: ${t.detail}`);
    return { status: "released" };
  });
}

export type ReleaseFailureResult =
  | { status: "retry"; failures: number }
  | { status: "cancelled"; failures: number }
  | { status: "stale" };

/**
 * §14: the adapter failed after all retries. `releasing` back to
 * `approved` (one more failure in a row); at the cap, in the same
 * transaction, the approval is cancelled back to `approved_from`
 * (`release-failed-repeatedly`), so a person has to approve again.
 */
export function recordReleaseFailure(
  db: Db,
  hostnameId: number,
  generation: number,
  now: number
): ReleaseFailureResult {
  return db.transaction((): ReleaseFailureResult => {
    const row = getHostname(db, hostnameId);
    if (
      row === null ||
      row.state !== "releasing" ||
      row.generation !== generation
    )
      return { status: "stale" };
    const back = applyTransitionWithin(
      db,
      row.id,
      "approved",
      "system",
      expected(row),
      {
        now,
        reason: "release-failed"
      }
    );
    if (!back.ok)
      throw new Error(`release failure: ${back.error}: ${back.detail}`);
    const failures = back.row.releaseFailures;
    if (afterReleaseFailure(failures) === "retry")
      return { status: "retry", failures };
    const cancel = applyTransitionWithin(
      db,
      row.id,
      back.row.approvedFrom as HostnameRow["state"],
      "system",
      expected(back.row),
      { now, reason: "release-failed-repeatedly" }
    );
    if (!cancel.ok)
      throw new Error(`release failure cap: ${cancel.error}: ${cancel.detail}`);
    return { status: "cancelled", failures };
  });
}

/** §14 reconcile: approved rows whose grace period has passed. */
export function findDueApprovals(db: Db, now: number): number[] {
  return db
    .exec<{ id: number }>(
      `SELECT id FROM hostnames WHERE state = 'approved' AND release_after <= ? ORDER BY id`,
      now
    )
    .map((r) => r.id);
}

/** §14 reconcile: rows `releasing` for more than 10 minutes (their run stopped). */
export function findStuckReleasing(
  db: Db,
  now: number
): { id: number; generation: number }[] {
  return db.exec<{ id: number; generation: number }>(
    `SELECT id, generation FROM hostnames WHERE state = 'releasing' AND updated_at < ? ORDER BY id`,
    now - RELEASING_STUCK_AFTER_MS
  );
}

/** Rows ReleaseWorkflow should start now: approved, due, and no halted sweep. */
export function releaseDueNow(
  row: HostnameRow | null,
  now: number,
  halted: boolean
): "due" | "not-approved" | "not-due" | "halted" {
  if (row === null || row.state !== "approved") return "not-approved";
  if (row.releaseAfter === null || row.releaseAfter > now) return "not-due";
  if (halted) return "halted";
  return "due";
}

function checkAt(
  db: Db,
  hostnameId: number,
  generation: number
): number | null {
  return (
    db.exec<{ id: number }>(
      "SELECT id FROM checks WHERE hostname_id = ? AND generation = ?",
      hostnameId,
      generation
    )[0]?.id ?? null
  );
}

const expected = (row: HostnameRow) => ({
  generation: row.generation,
  state: row.state,
  version: row.version
});
