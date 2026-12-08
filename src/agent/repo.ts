// The repository (DESIGN §7, §10): the only code that writes hostnames,
// checks and events. Synchronous, over Db.
//
// - State changes go through applyTransition: transition() decides, then
//   one compare-and-set UPDATE ... RETURNING and the event insert run in
//   one transaction. No returned row means stale, and nothing is written.
//   cursor.rowsWritten is not used: it counts index writes too (§10).
// - Field updates that are not state changes (generation, customer, check
//   fields) never touch `state`, and compare-and-set on what they depend on.
// - Every row read back is parsed (rows.ts), so a bad stored value throws.
// - `…Within` functions do not open a transaction; the caller must hold
//   one. The plain forms open their own.

import { MAX_CHECKS_STORED_PER_HOSTNAME } from "../config/limits";
import type {
  CustomerStatus,
  HostnameClass,
  RoutesToUs
} from "../core/classify";
import type { Cursor } from "../core/cursor";
import type { RouteRule } from "../core/routes";
import type { Settings } from "../core/settings";
import {
  transition,
  type Actor,
  type Expected,
  type RowSnapshot,
  type State,
  type TransitionContext
} from "../core/transition";
import type { Db } from "./db";
import {
  CHECK_COLUMNS,
  EVENT_COLUMNS,
  HOSTNAME_COLUMNS,
  parseCheckRow,
  parseEventRow,
  parseHostnameRow,
  parseSettingsRow,
  SETTINGS_COLUMNS,
  type CheckRow,
  type HostnameRow,
  type StoredEvent,
  type StoredSettings
} from "./rows";

// ---------------------------------------------------------------- hostnames

export function getHostname(db: Db, id: number): HostnameRow | null {
  const raw = db.exec(
    `SELECT ${HOSTNAME_COLUMNS} FROM hostnames WHERE id = ?`,
    id
  )[0];
  return raw === undefined ? null : parseHostnameRow(raw);
}

/** The row for `hostname` that is not released, if any. */
export function getLiveHostname(db: Db, hostname: string): HostnameRow | null {
  const raw = db.exec(
    `SELECT ${HOSTNAME_COLUMNS} FROM hostnames WHERE hostname = ? AND state <> 'released'`,
    hostname
  )[0];
  return raw === undefined ? null : parseHostnameRow(raw);
}

/** Rows per state, for the agent state the UI shows (§11). */
export function countByState(db: Db): { state: string; n: number }[] {
  return db.exec<{ state: string; n: number }>(
    "SELECT state, COUNT(*) AS n FROM hostnames GROUP BY state"
  );
}

/** Every row, or the rows in one state (what listHostnames pages through). */
export function countHostnames(db: Db, state?: State): number {
  return state === undefined
    ? db.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hostnames")[0].n
    : db.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM hostnames WHERE state = ?",
        state
      )[0].n;
}

export function countLiveHostnames(db: Db): number {
  return db.exec<{ n: number }>(
    "SELECT COUNT(*) AS n FROM hostnames WHERE state <> 'released'"
  )[0].n;
}

export interface NewHostname {
  /** Already normalized (normalizeHostname). */
  hostname: string;
  customerStatus: CustomerStatus;
  customerRef: string | null;
  inventoryRef?: string | null;
}

export type CreateResult =
  | { ok: true; row: HostnameRow }
  | { ok: false; error: "duplicate" | "invalid-transition"; detail: string };

/** §7 "(none) -> unknown". The caller checks the quota. */
export function createHostname(
  db: Db,
  input: NewHostname,
  actor: Actor,
  ctx: TransitionContext
): CreateResult {
  return db.transaction(() => createHostnameWithin(db, input, actor, ctx));
}

export function createHostnameWithin(
  db: Db,
  input: NewHostname,
  actor: Actor,
  ctx: TransitionContext
): CreateResult {
  const result = transition(null, "unknown", actor, null, ctx);
  if (!result.ok)
    return {
      ok: false,
      error: result.error === "stale" ? "invalid-transition" : result.error,
      detail: result.detail
    };
  if (result.noop) throw new Error("create cannot be a no-op");
  if (getLiveHostname(db, input.hostname) !== null) {
    return {
      ok: false,
      error: "duplicate",
      detail: "a live row exists for this hostname"
    };
  }

  const u = result.update;
  const inserted = db.exec<{ id: number }>(
    `INSERT INTO hostnames (hostname, generation, state, version, customer_ref, customer_status,
       approved_from, release_after, kept_until, inventory_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    input.hostname,
    u.generation,
    u.state,
    u.version,
    input.customerRef,
    input.customerStatus,
    u.approvedFrom,
    u.releaseAfter,
    u.keptUntil,
    input.inventoryRef ?? null,
    ctx.now,
    ctx.now
  );
  const id = inserted[0].id;
  insertEvent(db, id, result.event);
  return { ok: true, row: getHostname(db, id) as HostnameRow };
}

export type TransitionOutcome =
  | { ok: true; noop: boolean; row: HostnameRow }
  | {
      ok: false;
      error: "not-found" | "stale" | "invalid-transition";
      detail: string;
    };

/** §7: decide with transition(), then compare-and-set and the event, in one transaction. */
export function applyTransition(
  db: Db,
  id: number,
  to: State,
  actor: Actor,
  expected: Expected,
  ctx: TransitionContext
): TransitionOutcome {
  return db.transaction(() =>
    applyTransitionWithin(db, id, to, actor, expected, ctx)
  );
}

export function applyTransitionWithin(
  db: Db,
  id: number,
  to: State,
  actor: Actor,
  expected: Expected,
  ctx: TransitionContext
): TransitionOutcome {
  const row = getHostname(db, id);
  if (row === null)
    return { ok: false, error: "not-found", detail: `no hostname ${id}` };

  const result = transition(snapshot(row), to, actor, expected, ctx);
  if (!result.ok)
    return { ok: false, error: result.error, detail: result.detail };
  if (result.noop) return { ok: true, noop: true, row };

  const u = result.update;
  const where = result.where as Expected;
  const updated = db.exec(
    `UPDATE hostnames
        SET state = ?, version = ?, generation = ?, approved_from = ?, release_after = ?,
            kept_until = ?, release_failures = ?, updated_at = ?
      WHERE id = ? AND generation = ? AND state = ? AND version = ?
      RETURNING id`,
    u.state,
    u.version,
    u.generation,
    u.approvedFrom,
    u.releaseAfter,
    u.keptUntil,
    u.releaseFailures,
    ctx.now,
    id,
    where.generation,
    where.state,
    where.version
  );
  if (updated.length === 0)
    return { ok: false, error: "stale", detail: "the row changed" };

  insertEvent(db, id, result.event);
  return { ok: true, noop: false, row: getHostname(db, id) as HostnameRow };
}

/**
 * §7: requesting a check starts a new generation. Not a state change: the
 * version is unchanged. Compare-and-set on the generation; a released row
 * is never checked again.
 */
export function bumpGeneration(
  db: Db,
  id: number,
  expectedGeneration: number,
  now: number
): number | null {
  const rows = db.exec<{ generation: number }>(
    `UPDATE hostnames SET generation = generation + 1, check_requested_at = ?, updated_at = ?
      WHERE id = ? AND generation = ? AND state <> 'released'
      RETURNING generation`,
    now,
    now,
    id,
    expectedGeneration
  );
  return rows[0]?.generation ?? null;
}

export interface CustomerPatch {
  customerStatus?: CustomerStatus;
  customerRef?: string | null;
}

/**
 * PATCH /hostnames/{id}. Compare-and-set on the version (If-Match). The
 * version is bumped, since the row's representation changes. A change of
 * customer status also starts a new generation, so a check already in
 * flight, classified under the old status, is rejected when it records.
 */
export type CustomerResult =
  | { ok: true; row: HostnameRow }
  | { ok: false; error: "not-found" | "stale" };

export function updateCustomer(
  db: Db,
  id: number,
  expectedVersion: number,
  patch: CustomerPatch,
  now: number
): CustomerResult {
  return db.transaction(() =>
    updateCustomerWithin(db, id, expectedVersion, patch, now)
  );
}

export function updateCustomerWithin(
  db: Db,
  id: number,
  expectedVersion: number,
  patch: CustomerPatch,
  now: number
): CustomerResult {
  const row = getHostname(db, id);
  if (row === null) return { ok: false, error: "not-found" };
  const status = patch.customerStatus ?? row.customerStatus;
  const ref =
    patch.customerRef === undefined ? row.customerRef : patch.customerRef;
  const generation =
    status !== row.customerStatus ? row.generation + 1 : row.generation;

  const updated = db.exec(
    // A new generation marks a check as due (check_requested_at), so the
    // stuck-check reconcile runs one if nothing else does (§14).
    `UPDATE hostnames SET customer_status = ?, customer_ref = ?, generation = ?, version = version + 1, updated_at = ?,
            check_requested_at = CASE WHEN ? THEN ? ELSE check_requested_at END
      WHERE id = ? AND version = ? AND state <> 'released'
      RETURNING id`,
    status,
    ref,
    generation,
    now,
    generation !== row.generation ? 1 : 0,
    now,
    id,
    expectedVersion
  );
  if (updated.length === 0) return { ok: false, error: "stale" };
  return { ok: true, row: getHostname(db, id) as HostnameRow };
}

export type CustomerChange =
  | { ok: true; row: HostnameRow; cancelledApproval: boolean }
  | { ok: false; error: "not-found" | "stale" | "release-in-progress" };

/**
 * A change of customer fields, as PATCH and import make it (§10, §11).
 * A release in flight owns its row, so any change to a `releasing` row
 * is refused. On an `approved` row a status change first cancels the
 * approval back to `approved_from` (§7, reason customer-status-changed,
 * citing the latest check): it was made for the old status. The caller
 * requests a check when `cancelledApproval`. Joins the caller's
 * transaction.
 */
export function changeCustomerWithin(
  db: Db,
  id: number,
  expectedVersion: number,
  patch: CustomerPatch,
  now: number
): CustomerChange {
  const row = getHostname(db, id);
  if (row === null) return { ok: false, error: "not-found" };
  if (row.version !== expectedVersion) return { ok: false, error: "stale" };
  if (row.state === "releasing")
    return { ok: false, error: "release-in-progress" };
  const statusChanges =
    patch.customerStatus !== undefined &&
    patch.customerStatus !== row.customerStatus;

  let version = row.version;
  let cancelledApproval = false;
  if (statusChanges && row.state === "approved") {
    const checkId =
      db.exec<{ id: number | null }>(
        "SELECT MAX(id) AS id FROM checks WHERE hostname_id = ?",
        id
      )[0]?.id ?? null;
    const c = applyTransitionWithin(
      db,
      id,
      row.approvedFrom as State,
      "user",
      { generation: row.generation, state: row.state, version },
      {
        now,
        reason: "customer-status-changed",
        ...(checkId !== null ? { checkId } : {})
      }
    );
    if (!c.ok)
      throw new Error(`customer change cancel: ${c.error}: ${c.detail}`);
    version = c.row.version;
    cancelledApproval = true;
  }
  const r = updateCustomerWithin(db, id, version, patch, now);
  return r.ok ? { ok: true, row: r.row, cancelledApproval } : r;
}

export interface CheckFields {
  routesToUs: RoutesToUs | null;
  notRoutingSince: number | null;
  consecutiveDnsErrors: number;
  lastCheckedAt: number;
}

/**
 * The fields a recorded check sets (§12, §14). Not a state change, so no
 * version bump. Compare-and-set on the generation. Joins the caller's
 * transaction (recordCheck).
 */
export function setCheckFields(
  db: Db,
  id: number,
  generation: number,
  fields: CheckFields,
  now: number
): boolean {
  const updated = db.exec(
    `UPDATE hostnames
        SET routes_to_us = ?, not_routing_since = ?, consecutive_dns_errors = ?, last_checked_at = ?, updated_at = ?
      WHERE id = ? AND generation = ?
      RETURNING id`,
    fields.routesToUs,
    fields.notRoutingSince,
    fields.consecutiveDnsErrors,
    fields.lastCheckedAt,
    now,
    id,
    generation
  );
  return updated.length === 1;
}

export interface ListOptions {
  state?: State;
  /** 1 or more; the caller bounds it. */
  limit: number;
  /** From a previous page's `next`. */
  after?: Cursor;
}

/** Ordered by (created_at, id). `next` is null on the last page. */
export function listHostnames(
  db: Db,
  options: ListOptions
): { items: HostnameRow[]; next: Cursor | null } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.state !== undefined) {
    where.push("state = ?");
    params.push(options.state);
  }
  if (options.after !== undefined) {
    where.push("(created_at > ? OR (created_at = ? AND id > ?))");
    params.push(
      options.after.createdAt,
      options.after.createdAt,
      options.after.id
    );
  }
  const rows = db
    .exec(
      `SELECT ${HOSTNAME_COLUMNS} FROM hostnames
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at, id LIMIT ?`,
      ...params,
      options.limit + 1
    )
    .map(parseHostnameRow);

  const items = rows.slice(0, options.limit);
  const last = items[items.length - 1];
  const next =
    rows.length > options.limit && last !== undefined
      ? { createdAt: last.createdAt, id: last.id }
      : null;
  return { items, next };
}

// ------------------------------------------------------------------- checks

export interface NewCheck {
  hostnameId: number;
  generation: number;
  sweepId: number | null;
  startedAt: number;
  finishedAt: number;
  outcome: "evidence" | "dns_error";
  class: HostnameClass | null;
  routesToUs: RoutesToUs | null;
  rule: RouteRule | null;
  evidenceJson: string;
  findingsJson: string;
}

/** Returns the new id, or null when this generation is already recorded. */
export function insertCheck(db: Db, check: NewCheck): number | null {
  const rows = db.exec<{ id: number }>(
    `INSERT INTO checks (hostname_id, generation, sweep_id, started_at, finished_at, outcome, class,
       routes_to_us, rule, evidence_json, findings_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (hostname_id, generation) DO NOTHING
     RETURNING id`,
    check.hostnameId,
    check.generation,
    check.sweepId,
    check.startedAt,
    check.finishedAt,
    check.outcome,
    check.class,
    check.routesToUs,
    check.rule,
    check.evidenceJson,
    check.findingsJson
  );
  return rows[0]?.id ?? null;
}

/** Newest first. */
export function listChecks(db: Db, hostnameId: number): CheckRow[] {
  return db
    .exec(
      `SELECT ${CHECK_COLUMNS} FROM checks WHERE hostname_id = ? ORDER BY id DESC`,
      hostnameId
    )
    .map(parseCheckRow);
}

/** The newest check that produced evidence (not a dns_error): NS_CHANGED compares with it. */
export function latestEvidenceCheck(
  db: Db,
  hostnameId: number
): CheckRow | null {
  const raw = db.exec(
    `SELECT ${CHECK_COLUMNS} FROM checks WHERE hostname_id = ? AND outcome = 'evidence' ORDER BY id DESC LIMIT 1`,
    hostnameId
  )[0];
  return raw === undefined ? null : parseCheckRow(raw);
}

/**
 * §10: keeps the newest `keep` checks that no event references, plus every
 * check an event references (guarantee 7: the evidence behind a state
 * change survives). Returns how many were deleted.
 */
export function pruneChecks(
  db: Db,
  hostnameId: number,
  keep: number = MAX_CHECKS_STORED_PER_HOSTNAME
): number {
  return db.exec(
    `DELETE FROM checks
      WHERE hostname_id = ?1
        AND id NOT IN (SELECT check_id FROM events WHERE check_id IS NOT NULL)
        AND id NOT IN (
          SELECT id FROM checks
           WHERE hostname_id = ?1
             AND id NOT IN (SELECT check_id FROM events WHERE check_id IS NOT NULL)
           ORDER BY id DESC
           LIMIT ?2)
      RETURNING id`,
    hostnameId,
    keep
  ).length;
}

// ------------------------------------------------------------------- events

/** Oldest first. */
export function listEvents(db: Db, hostnameId: number): StoredEvent[] {
  return db
    .exec(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE hostname_id = ? ORDER BY id`,
      hostnameId
    )
    .map(parseEventRow);
}

function insertEvent(
  db: Db,
  hostnameId: number,
  event: {
    generation: number;
    fromState: State | null;
    toState: State;
    actor: Actor;
    reason: string;
    checkId: number | null;
    keptUntil: number | null;
    at: number;
  }
): void {
  db.exec(
    `INSERT INTO events (hostname_id, generation, from_state, to_state, actor, reason, check_id, kept_until, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hostnameId,
    event.generation,
    event.fromState,
    event.toState,
    event.actor,
    event.reason,
    event.checkId,
    event.keptUntil,
    event.at
  );
}

// ----------------------------------------------------------------- settings

export function getSettings(db: Db): StoredSettings | null {
  const raw = db.exec(
    `SELECT ${SETTINGS_COLUMNS} FROM settings WHERE id = 1`
  )[0];
  return raw === undefined ? null : parseSettingsRow(raw);
}

/**
 * Compare-and-set on the version: `null` means "no settings yet". The row
 * reset that a settings change causes (§11) is the caller's, in the same
 * transaction (Milestone 2 step 10).
 */
export function putSettings(
  db: Db,
  settings: Settings,
  expectedVersion: number | null,
  now: number
): { ok: true; version: number } | { ok: false } {
  const values = [
    settings.saasTarget,
    JSON.stringify(settings.apexIps),
    settings.graceDaysAbandoned,
    settings.graceDaysCaptive,
    settings.demoMode ? 1 : 0,
    settings.inventorySource,
    now
  ];
  const rows =
    expectedVersion === null
      ? db.exec<{ version: number }>(
          `INSERT INTO settings (id, saas_target, apex_ips_json, grace_days_abandoned, grace_days_captive,
             demo_mode, inventory_source, updated_at, version)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT (id) DO NOTHING
           RETURNING version`,
          ...values
        )
      : db.exec<{ version: number }>(
          `UPDATE settings
              SET saas_target = ?, apex_ips_json = ?, grace_days_abandoned = ?, grace_days_captive = ?,
                  demo_mode = ?, inventory_source = ?, updated_at = ?, version = version + 1
            WHERE id = 1 AND version = ?
            RETURNING version`,
          ...values,
          expectedVersion
        );
  return rows[0] === undefined
    ? { ok: false }
    : { ok: true, version: rows[0].version };
}

function snapshot(row: HostnameRow): RowSnapshot {
  return {
    generation: row.generation,
    state: row.state,
    version: row.version,
    approvedFrom: row.approvedFrom,
    releaseAfter: row.releaseAfter,
    keptUntil: row.keptUntil,
    releaseFailures: row.releaseFailures
  };
}

/**
 * Demo seed only (src/seed/demo.ts): backdates not_routing_since so the
 * suspect case exists without waiting 7 days. A field, not a state; no
 * other code calls this.
 */
export function seedNotRoutingSince(db: Db, id: number, at: number): void {
  db.exec("UPDATE hostnames SET not_routing_since = ? WHERE id = ?", at, id);
}
