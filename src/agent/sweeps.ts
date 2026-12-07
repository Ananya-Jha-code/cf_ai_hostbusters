// Sweeps (DESIGN §14): a fan-out run by the agent. A sweep snapshots every
// hostname that is not kept, releasing or released into sweep_items, then
// keeps at most CHECK_CONCURRENCY checks in flight until every item is
// done. The state lives in SQLite, so a sweep survives eviction: whatever
// wakes the agent (a recorded check, the reconcile timer) calls
// refreshSweep and starts the next items.
//
// An item is pending (not started), in flight (started, not done) or done.
// Starting is two writes: refreshSweep claims it (started_at), then the
// agent records the generation it requested (markItemRequested). A claim
// whose request never happened is released after CHECK_STUCK_AFTER_MS.

import { CHECK_STUCK_AFTER_MS } from "../config/limits";
import { breakerTripped } from "../core/breaker";
import type { HostnameClass } from "../core/classify";
import {
  NOT_SWEPT,
  resolveInFlightItem,
  slotsToFill,
  summarizeSweep,
  type ItemOutcome,
  type SweepCounts
} from "../core/sweep-plan";
import type { Actor, State } from "../core/transition";
import type { Db } from "./db";
import { getSettings } from "./repo";

export type CreateSweepResult =
  | { status: "created"; sweepId: number; total: number }
  | { status: "already-running"; sweepId: number }
  | { status: "halted"; sweepId: number }
  | { status: "no-settings" };

/** The newest sweep, running or not. */
export function latestSweepId(db: Db): number | null {
  return (
    db.exec<{ id: number }>("SELECT id FROM sweeps ORDER BY id DESC LIMIT 1")[0]
      ?.id ?? null
  );
}

export function runningSweepId(db: Db): number | null {
  return (
    db.exec<{ id: number }>(
      "SELECT id FROM sweeps WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1"
    )[0]?.id ?? null
  );
}

/**
 * §14 circuit breaker: the sweep halted and not yet acknowledged, if any.
 * While there is one, no sweep starts, approvals are refused and releases
 * that come due wait.
 */
export function haltedSweepId(db: Db): number | null {
  return (
    db.exec<{ id: number }>(
      `SELECT id FROM sweeps WHERE halted_reason IS NOT NULL AND acknowledged_at IS NULL
        ORDER BY id DESC LIMIT 1`
    )[0]?.id ?? null
  );
}

export const BREAKER_HALT_REASON = "circuit-breaker";

/**
 * §14: a check recorded for this sweep moved the row's routing from yes
 * to no. Marks the item, and halts the sweep if the breaker trips: the
 * sweep closes (items not done are skipped, so no more checks start), its
 * ETag counter goes up, and a sweep_events row records it. Joins the
 * caller's transaction (recordCheck's). Returns whether it halted now.
 */
export function noteRoutingFlipWithin(
  db: Db,
  sweepId: number,
  hostnameId: number,
  now: number
): boolean {
  const sweep = db.exec<{ finished_at: number | null; total: number }>(
    "SELECT finished_at, total FROM sweeps WHERE id = ?",
    sweepId
  )[0];
  // A closed sweep (finished, halted, or closed by a settings change) is
  // left as it closed: a late check from one of its runs changes nothing.
  if (sweep === undefined || sweep.finished_at !== null) return false;
  const marked = db.exec(
    `UPDATE sweep_items SET flipped = 1
      WHERE sweep_id = ? AND hostname_id = ? AND flipped = 0 RETURNING hostname_id`,
    sweepId,
    hostnameId
  );
  if (marked.length === 0) return false;
  const flipped = flippedCount(db, sweepId);
  if (!breakerTripped(flipped, sweep.total)) return false;

  // Items whose check is recorded (this one included) are done, not
  // skipped; only the rest are closed.
  resolveInFlightWithin(db, sweepId, now);
  closeSweepWithin(db, sweepId, now);
  db.exec(
    "UPDATE sweeps SET halted_reason = ?, etag_seq = etag_seq + 1 WHERE id = ?",
    BREAKER_HALT_REASON,
    sweepId
  );
  insertSweepEvent(db, sweepId, "breaker-tripped", "system", now);
  return true;
}

export type AcknowledgeResult =
  | { status: "acknowledged" }
  | { status: "not-found" }
  | { status: "not-halted" };

/**
 * §14: the operator acknowledges a halted sweep. Bumps its ETag counter
 * and writes a sweep_events row. Joins the caller's transaction, which
 * has already checked If-Match.
 */
export function acknowledgeSweepWithin(
  db: Db,
  sweepId: number,
  now: number
): AcknowledgeResult {
  const s = db.exec<{
    halted_reason: string | null;
    acknowledged_at: number | null;
  }>(
    "SELECT halted_reason, acknowledged_at FROM sweeps WHERE id = ?",
    sweepId
  )[0];
  if (s === undefined) return { status: "not-found" };
  if (s.halted_reason === null || s.acknowledged_at !== null)
    return { status: "not-halted" };
  db.exec(
    "UPDATE sweeps SET acknowledged_at = ?, etag_seq = etag_seq + 1 WHERE id = ?",
    now,
    sweepId
  );
  insertSweepEvent(db, sweepId, "acknowledged", "user", now);
  return { status: "acknowledged" };
}

export interface SweepEventRow {
  id: number;
  sweepId: number;
  kind: "breaker-tripped" | "acknowledged";
  actor: Actor;
  flipped: number;
  total: number;
  at: number;
}

export function listSweepEvents(db: Db, sweepId: number): SweepEventRow[] {
  return db
    .exec<{
      id: number;
      sweep_id: number;
      kind: SweepEventRow["kind"];
      actor: Actor;
      flipped: number;
      total: number;
      at: number;
    }>(
      "SELECT id, sweep_id, kind, actor, flipped, total, at FROM sweep_events WHERE sweep_id = ? ORDER BY id",
      sweepId
    )
    .map((r) => ({
      id: r.id,
      sweepId: r.sweep_id,
      kind: r.kind,
      actor: r.actor,
      flipped: r.flipped,
      total: r.total,
      at: r.at
    }));
}

function flippedCount(db: Db, sweepId: number): number {
  return db.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sweep_items WHERE sweep_id = ? AND flipped = 1",
    sweepId
  )[0].n;
}

function insertSweepEvent(
  db: Db,
  sweepId: number,
  kind: SweepEventRow["kind"],
  actor: Actor,
  now: number
): void {
  const total = db.exec<{ total: number }>(
    "SELECT total FROM sweeps WHERE id = ?",
    sweepId
  )[0].total;
  db.exec(
    "INSERT INTO sweep_events (sweep_id, kind, actor, flipped, total, at) VALUES (?, ?, ?, ?, ?, ?)",
    sweepId,
    kind,
    actor,
    flippedCount(db, sweepId),
    total,
    now
  );
}

export function createSweep(
  db: Db,
  requestedBy: Actor,
  now: number
): CreateSweepResult {
  return db.transaction(() => {
    if (getSettings(db) === null) return { status: "no-settings" } as const;
    const running = runningSweepId(db);
    if (running !== null)
      return { status: "already-running", sweepId: running } as const;
    // §14: no new sweep until the operator acknowledges the halt.
    const halted = haltedSweepId(db);
    if (halted !== null) return { status: "halted", sweepId: halted } as const;

    const sweepId = db.exec<{ id: number }>(
      "INSERT INTO sweeps (started_at, requested_by, total) VALUES (?, ?, 0) RETURNING id",
      now,
      requestedBy
    )[0].id;
    const notSwept = NOT_SWEPT.map((s) => `'${s}'`).join(", ");
    db.exec(
      `INSERT INTO sweep_items (sweep_id, hostname_id)
       SELECT ?, id FROM hostnames WHERE state NOT IN (${notSwept}) ORDER BY id`,
      sweepId
    );
    const total = db.exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sweep_items WHERE sweep_id = ?",
      sweepId
    )[0].n;
    db.exec("UPDATE sweeps SET total = ? WHERE id = ?", total, sweepId);
    return { status: "created", sweepId, total } as const;
  });
}

/**
 * Resolves in-flight items, finishes the sweep when nothing is left, and
 * otherwise claims pending items up to the concurrency limit. Returns the
 * hostname ids the caller must now request checks for.
 */
export function refreshSweep(
  db: Db,
  sweepId: number,
  now: number
): { claimed: number[]; finished: boolean } {
  return db.transaction(() => {
    const sweep = db.exec<{ finished_at: number | null }>(
      "SELECT finished_at FROM sweeps WHERE id = ?",
      sweepId
    )[0];
    if (sweep === undefined) throw new Error(`no sweep ${sweepId}`);
    if (sweep.finished_at !== null) return { claimed: [], finished: true };

    // A claim whose request never happened (the agent stopped between the
    // two writes) goes back to pending.
    db.exec(
      `UPDATE sweep_items SET started_at = NULL
        WHERE sweep_id = ? AND done_at IS NULL AND generation IS NULL
          AND started_at IS NOT NULL AND started_at < ?`,
      sweepId,
      now - CHECK_STUCK_AFTER_MS
    );

    resolveInFlightWithin(db, sweepId, now);

    // Pending items whose row has since become kept, releasing or released
    // are skipped rather than checked.
    const notSwept = NOT_SWEPT.map((s) => `'${s}'`).join(", ");
    db.exec(
      `UPDATE sweep_items SET done_at = ?, outcome = 'skipped'
        WHERE sweep_id = ? AND started_at IS NULL AND done_at IS NULL
          AND hostname_id IN (SELECT id FROM hostnames WHERE state IN (${notSwept}))`,
      now,
      sweepId
    );

    const counts = db.exec<{
      in_flight: number;
      pending: number;
      done: number;
    }>(
      `SELECT
         SUM(started_at IS NOT NULL AND done_at IS NULL) AS in_flight,
         SUM(started_at IS NULL AND done_at IS NULL) AS pending,
         SUM(done_at IS NOT NULL) AS done
       FROM sweep_items WHERE sweep_id = ?`,
      sweepId
    )[0];
    const inFlightCount = counts.in_flight ?? 0;
    const pending = counts.pending ?? 0;
    const done = counts.done ?? 0;

    if (inFlightCount + pending === 0) {
      db.exec(
        "UPDATE sweeps SET finished_at = ?, checked = ?, by_class_json = ? WHERE id = ?",
        now,
        done,
        JSON.stringify(summarize(db, sweepId)),
        sweepId
      );
      return { claimed: [], finished: true };
    }

    const claimed = db
      .exec<{ hostname_id: number }>(
        `UPDATE sweep_items SET started_at = ?
          WHERE sweep_id = ? AND hostname_id IN (
            SELECT hostname_id FROM sweep_items
             WHERE sweep_id = ? AND started_at IS NULL AND done_at IS NULL
             ORDER BY hostname_id LIMIT ?)
          RETURNING hostname_id`,
        now,
        sweepId,
        sweepId,
        slotsToFill(inFlightCount, pending)
      )
      .map((r) => r.hostname_id)
      .sort((a, b) => a - b);
    db.exec("UPDATE sweeps SET checked = ? WHERE id = ?", done, sweepId);
    return { claimed, finished: false };
  });
}

/**
 * In flight with a known generation: done once a check at that generation
 * or later exists, or skipped if the row left the sweep. Joins the
 * caller's transaction.
 */
function resolveInFlightWithin(db: Db, sweepId: number, now: number): void {
  const inFlight = db.exec<{ hostname_id: number; generation: number }>(
    `SELECT hostname_id, generation FROM sweep_items
      WHERE sweep_id = ? AND done_at IS NULL AND generation IS NOT NULL`,
    sweepId
  );
  for (const item of inFlight) {
    const resolution = resolveInFlightItem(
      item,
      hostView(db, item.hostname_id)
    );
    if (resolution.kind === "done")
      markDone(
        db,
        sweepId,
        item.hostname_id,
        resolution.outcome,
        resolution.class,
        now
      );
  }
}

/** The generation requested for a claimed item. */
export function markItemRequested(
  db: Db,
  sweepId: number,
  hostnameId: number,
  generation: number
): void {
  db.exec(
    "UPDATE sweep_items SET generation = ? WHERE sweep_id = ? AND hostname_id = ? AND done_at IS NULL",
    generation,
    sweepId,
    hostnameId
  );
}

/** A claimed item whose check could not be requested (for example, the row is now releasing). */
export function markItemSkipped(
  db: Db,
  sweepId: number,
  hostnameId: number,
  now: number
): void {
  markDone(db, sweepId, hostnameId, "skipped", null, now);
}

export interface SweepView {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  requestedBy: Actor;
  total: number;
  checked: number;
  inFlight: number;
  pending: number;
  /** Counts by class, DNS errors and skipped items, of the items done so far. */
  byClass: SweepCounts;
  haltedReason: string | null;
  /** §14: items whose check moved routing from yes to no. */
  flipped: number;
  acknowledgedAt: number | null;
  /** The ETag counter: "sweep.<id>.<etagSeq>". */
  etagSeq: number;
}

export function getSweep(db: Db, sweepId: number): SweepView | null {
  const s = db.exec<{
    id: number;
    started_at: number;
    finished_at: number | null;
    requested_by: Actor;
    total: number;
    halted_reason: string | null;
    acknowledged_at: number | null;
    etag_seq: number;
  }>(
    "SELECT id, started_at, finished_at, requested_by, total, halted_reason, acknowledged_at, etag_seq FROM sweeps WHERE id = ?",
    sweepId
  )[0];
  if (s === undefined) return null;
  const c = db.exec<{
    in_flight: number | null;
    pending: number | null;
    done: number | null;
  }>(
    `SELECT SUM(started_at IS NOT NULL AND done_at IS NULL) AS in_flight,
            SUM(started_at IS NULL AND done_at IS NULL) AS pending,
            SUM(done_at IS NOT NULL) AS done
       FROM sweep_items WHERE sweep_id = ?`,
    sweepId
  )[0];
  return {
    id: s.id,
    startedAt: s.started_at,
    finishedAt: s.finished_at,
    requestedBy: s.requested_by,
    total: s.total,
    checked: c.done ?? 0,
    inFlight: c.in_flight ?? 0,
    pending: c.pending ?? 0,
    byClass: summarize(db, sweepId),
    haltedReason: s.halted_reason,
    flipped: flippedCount(db, sweepId),
    acknowledgedAt: s.acknowledged_at,
    etagSeq: s.etag_seq
  };
}

export interface SweepItemRow {
  hostnameId: number;
  generation: number | null;
  startedAt: number | null;
  doneAt: number | null;
  outcome: ItemOutcome | null;
  class: HostnameClass | null;
}

export function listSweepItems(db: Db, sweepId: number): SweepItemRow[] {
  return db
    .exec<{
      hostname_id: number;
      generation: number | null;
      started_at: number | null;
      done_at: number | null;
      outcome: ItemOutcome | null;
      class: HostnameClass | null;
    }>(
      "SELECT hostname_id, generation, started_at, done_at, outcome, class FROM sweep_items WHERE sweep_id = ? ORDER BY hostname_id",
      sweepId
    )
    .map((r) => ({
      hostnameId: r.hostname_id,
      generation: r.generation,
      startedAt: r.started_at,
      doneAt: r.done_at,
      outcome: r.outcome,
      class: r.class
    }));
}

/**
 * Work that still needs the reconcile timer: a running sweep, a requested
 * check with no check row yet, an approved row past its grace period, or
 * a row releasing (§14).
 */
export function reconcileWorkRemains(db: Db, now: number): boolean {
  if (runningSweepId(db) !== null) return true;
  if (
    db.exec(
      `SELECT 1 FROM hostnames
        WHERE (state = 'approved' AND release_after <= ?) OR state = 'releasing'
        LIMIT 1`,
      now
    ).length > 0
  )
    return true;
  return (
    db.exec(
      `SELECT 1 FROM hostnames h
        WHERE h.state NOT IN ('releasing', 'released') AND h.check_requested_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.hostname_id = h.id AND c.generation = h.generation)
        LIMIT 1`
    ).length > 0
  );
}

function hostView(db: Db, hostnameId: number) {
  const host = db.exec<{ state: State }>(
    "SELECT state FROM hostnames WHERE id = ?",
    hostnameId
  )[0];
  if (host === undefined) return null;
  const check = db.exec<{
    generation: number;
    outcome: "evidence" | "dns_error";
    class: HostnameClass | null;
  }>(
    "SELECT generation, outcome, class FROM checks WHERE hostname_id = ? ORDER BY generation DESC LIMIT 1",
    hostnameId
  )[0];
  return { state: host.state, latestCheck: check ?? null };
}

function markDone(
  db: Db,
  sweepId: number,
  hostnameId: number,
  outcome: ItemOutcome,
  cls: HostnameClass | null,
  now: number
): void {
  db.exec(
    `UPDATE sweep_items SET done_at = ?, outcome = ?, class = ?, started_at = COALESCE(started_at, ?)
      WHERE sweep_id = ? AND hostname_id = ? AND done_at IS NULL`,
    now,
    outcome,
    cls,
    now,
    sweepId,
    hostnameId
  );
}

function summarize(db: Db, sweepId: number): SweepCounts {
  const done = db.exec<{ outcome: ItemOutcome; class: HostnameClass | null }>(
    "SELECT outcome, class FROM sweep_items WHERE sweep_id = ? AND done_at IS NOT NULL",
    sweepId
  );
  return summarizeSweep(done);
}

/**
 * Finishes a running sweep now: every item not yet done is skipped. Used
 * when settings change (§11): the generation bump rejects the checks of
 * items in flight, so they would otherwise never finish. Joins the
 * caller's transaction.
 */
export function closeSweepWithin(db: Db, sweepId: number, now: number): void {
  db.exec(
    `UPDATE sweep_items SET done_at = ?, outcome = 'skipped', started_at = COALESCE(started_at, ?)
      WHERE sweep_id = ? AND done_at IS NULL`,
    now,
    now,
    sweepId
  );
  const done = db.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sweep_items WHERE sweep_id = ? AND done_at IS NOT NULL",
    sweepId
  )[0].n;
  db.exec(
    "UPDATE sweeps SET finished_at = ?, checked = ?, by_class_json = ? WHERE id = ? AND finished_at IS NULL",
    now,
    done,
    JSON.stringify(summarize(db, sweepId)),
    sweepId
  );
}
