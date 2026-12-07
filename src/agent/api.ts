// The REST API's agent side (DESIGN §11). The Worker parses the request
// (src/http/api.ts) and makes one RPC call, SweepAgent.handleApi(call).
// Preconditions (If-Match) are checked inside the same transaction as the
// write they guard, so they cannot race it. Replies are plain data; the
// Worker turns them into HTTP.

import { z } from "zod";
import {
  RATE_LIMIT_CHECK_REQUESTS,
  RATE_LIMIT_SWEEP_STARTS
} from "../config/limits";
import type { Cursor } from "../core/cursor";
import { encodeCursor } from "../core/cursor";
import { rateLimit } from "../core/rate-limit";
import { CustomerStatusSchema } from "../core/schemas";
import { validateSettings, type Settings } from "../core/settings";
import { settingsChangeAllowed, type State } from "../core/transition";
import {
  checkIfMatch,
  hostnameEtag,
  IF_MATCH_SYNTAX_DETAIL,
  ifNoneMatchHits,
  settingsEtag,
  sweepEtag
} from "../http/etag";
import type { ProblemSlug } from "../http/problem";
import type { Db } from "./db";
import { CustomerRef, importHostnames } from "./import";
import {
  applyTransitionWithin,
  getHostname,
  getSettings,
  listHostnames,
  putSettings,
  updateCustomerWithin,
  type CustomerPatch
} from "./repo";
import {
  CHECK_COLUMNS,
  EVENT_COLUMNS,
  parseCheckRow,
  parseEventRow
} from "./rows";
import {
  acknowledgeSweepWithin,
  closeSweepWithin,
  getSweep,
  runningSweepId
} from "./sweeps";
import {
  checkView,
  eventView,
  hostnameView,
  settingsView,
  sweepView
} from "./views";

export type ApiCall =
  | { route: "settings.get"; ifNoneMatch: string | null }
  | { route: "settings.put"; ifMatch: string | null; body: unknown }
  | { route: "hostnames.import"; body: unknown }
  | { route: "hostnames.list"; state?: State; limit: number; after?: Cursor }
  | { route: "hostnames.get"; id: number; ifNoneMatch: string | null }
  | {
      route: "hostnames.patch";
      id: number;
      ifMatch: string | null;
      body: unknown;
    }
  | { route: "hostnames.checks"; id: number; limit: number; after?: Cursor }
  | { route: "hostnames.events"; id: number; limit: number; after?: Cursor }
  | { route: "hostnames.check"; id: number }
  | { route: "sweeps.start" }
  | { route: "sweeps.get"; id: number }
  | { route: "sweeps.acknowledge"; id: number; ifMatch: string | null };

export type FieldError = { field: string; code: string; detail?: string };

export type ApiReply =
  | { kind: "json"; status: 200 | 202; body: unknown; etag?: string }
  | { kind: "not-modified"; etag: string }
  | {
      kind: "problem";
      status: number;
      slug: ProblemSlug;
      detail?: string;
      extensions?: Record<string, unknown>;
      headers?: Record<string, string>;
    };

const json = (
  body: unknown,
  etag?: string,
  status: 200 | 202 = 200
): ApiReply => ({
  kind: "json",
  status,
  body,
  ...(etag !== undefined ? { etag } : {})
});
const fail = (
  status: number,
  slug: ProblemSlug,
  detail?: string,
  extensions?: Record<string, unknown>,
  headers?: Record<string, string>
): ApiReply => ({ kind: "problem", status, slug, detail, extensions, headers });

const notFound = () => fail(404, "not-found");

// ------------------------------------------------------------------ settings

export function getSettingsApi(db: Db, ifNoneMatch: string | null): ApiReply {
  const stored = getSettings(db);
  const etag = settingsEtag(stored?.version ?? 0);
  if (ifNoneMatchHits(ifNoneMatch, etag)) return { kind: "not-modified", etag };
  return json(
    { settings: stored === null ? null : settingsView(stored) },
    etag
  );
}

/**
 * PUT /settings (§11): 409 while any row is releasing. Otherwise, in one
 * transaction: store the settings, reset class and approved rows to
 * unknown through transition(), bump every live row's generation (a check
 * in flight under the old settings is then rejected), and close a running
 * sweep (its in-flight checks would be rejected too). Equal settings
 * change nothing. No new sweep is started: the user starts one.
 */
export function putSettingsApi(
  db: Db,
  ifMatch: string | null,
  body: unknown,
  now: number
): ApiReply {
  const valid = validateSettings(body);
  if (!valid.ok) {
    return fail(400, "invalid-request", "the settings are not valid", {
      errors: valid.errors
    });
  }
  return db.transaction(() => {
    const stored = getSettings(db);
    const pre = checkIfMatch(ifMatch, settingsEtag(stored?.version ?? 0));
    if (pre === "precondition-required")
      return fail(428, "precondition-required", "If-Match is required");
    if (pre === "invalid")
      return fail(400, "invalid-request", IF_MATCH_SYNTAX_DETAIL);
    if (pre === "precondition-failed")
      return fail(412, "precondition-failed", "the settings have changed");

    if (stored !== null && sameSettings(stored, valid.settings)) {
      return json(
        { settings: settingsView(stored), reset: 0 },
        settingsEtag(stored.version)
      );
    }
    const states = db
      .exec<{ state: State }>(
        "SELECT state FROM hostnames WHERE state <> 'released'"
      )
      .map((r) => r.state);
    if (!settingsChangeAllowed(states)) {
      return fail(409, "conflict", "a release is in progress", {
        reason: "release-in-progress"
      });
    }

    const put = putSettings(db, valid.settings, stored?.version ?? null, now);
    if (!put.ok)
      return fail(412, "precondition-failed", "the settings have changed");

    let reset = 0;
    const toReset = db.exec<{ id: number }>(
      `SELECT id FROM hostnames
        WHERE state IN ('healthy', 'watching', 'drifted', 'suspect', 'abandoned', 'captive', 'approved')`
    );
    for (const { id } of toReset) {
      const row = getHostname(db, id)!;
      const r = applyTransitionWithin(db, id, "unknown", "user", row, {
        now,
        reason: "settings-changed"
      });
      if (!r.ok) throw new Error(`settings reset failed: ${r.error}`);
      if (!r.noop) reset++;
    }
    db.exec(
      "UPDATE hostnames SET generation = generation + 1, updated_at = ? WHERE state <> 'released'",
      now
    );
    const sweepId = runningSweepId(db);
    if (sweepId !== null) closeSweepWithin(db, sweepId, now);

    const after = getSettings(db)!;
    return json(
      { settings: settingsView(after), reset },
      settingsEtag(after.version)
    );
  });
}

function sameSettings(a: Settings, b: Settings): boolean {
  return (
    a.saasTarget === b.saasTarget &&
    JSON.stringify(a.apexIps) === JSON.stringify(b.apexIps) &&
    a.graceDaysAbandoned === b.graceDaysAbandoned &&
    a.graceDaysCaptive === b.graceDaysCaptive &&
    a.demoMode === b.demoMode &&
    a.inventorySource === b.inventorySource
  );
}

// ----------------------------------------------------------------- hostnames

export function importApi(db: Db, body: unknown, now: number): ApiReply {
  const r = importHostnames(db, body, "user", now);
  if (!r.ok) {
    const detail =
      r.error === "too-many-rows"
        ? "at most 200 rows"
        : "the body must be a list of rows";
    return fail(400, "invalid-request", detail, {
      errors: [{ field: "", code: r.error }]
    });
  }
  return json({
    results: r.results.map((x) =>
      x.ok
        ? { index: x.index, outcome: x.outcome, id: x.id, hostname: x.hostname }
        : {
            index: x.index,
            error: x.error,
            ...(x.detail !== undefined ? { detail: x.detail } : {})
          }
    ),
    counts: r.counts
  });
}

export function listApi(
  db: Db,
  call: Extract<ApiCall, { route: "hostnames.list" }>
): ApiReply {
  const page = listHostnames(db, {
    limit: call.limit,
    ...(call.state !== undefined ? { state: call.state } : {}),
    ...(call.after !== undefined ? { after: call.after } : {})
  });
  return json({
    items: page.items.map((row) =>
      hostnameView(row, latestCheckId(db, row.id))
    ),
    next_cursor: page.next === null ? null : encodeCursor(page.next)
  });
}

export function getHostnameApi(
  db: Db,
  id: number,
  ifNoneMatch: string | null
): ApiReply {
  const row = getHostname(db, id);
  if (row === null) return notFound();
  const latest = latestCheck(db, id);
  const view = hostnameView(row, latest?.id ?? null);
  if (ifNoneMatchHits(ifNoneMatch, view.etag))
    return { kind: "not-modified", etag: view.etag };
  return json(
    { ...view, latest_check: latest === null ? null : checkView(latest, null) },
    view.etag
  );
}

const PatchBody = z
  .strictObject({
    customer_status: CustomerStatusSchema.optional(),
    customer_ref: CustomerRef.nullable().optional()
  })
  .refine(
    (b) => b.customer_status !== undefined || b.customer_ref !== undefined,
    {
      message: "give customer_status or customer_ref"
    }
  );

/** PATCH /hostnames/{id}: If-Match against "<id>.<version>.<latestCheckId>", in the write's transaction. */
export function patchHostnameApi(
  db: Db,
  id: number,
  ifMatch: string | null,
  body: unknown,
  now: number
): ApiReply {
  const parsed = PatchBody.safeParse(body);
  if (!parsed.success) {
    return fail(400, "invalid-request", "the body is not valid", {
      errors: parsed.error.issues.map((i) => ({
        field: i.path.join(".") || "",
        code: "invalid",
        detail: i.message
      }))
    });
  }
  return db.transaction(() => {
    const row = getHostname(db, id);
    if (row === null) return notFound();
    if (row.state === "released")
      return fail(409, "conflict", "the hostname is released", {
        reason: "released"
      });
    const pre = checkIfMatch(
      ifMatch,
      hostnameEtag(row.id, row.version, latestCheckId(db, id))
    );
    if (pre === "precondition-required")
      return fail(428, "precondition-required", "If-Match is required");
    if (pre === "invalid")
      return fail(400, "invalid-request", IF_MATCH_SYNTAX_DETAIL);
    if (pre === "precondition-failed")
      return fail(412, "precondition-failed", "the hostname has changed");

    const patch: CustomerPatch = {};
    if (
      parsed.data.customer_status !== undefined &&
      parsed.data.customer_status !== row.customerStatus
    ) {
      patch.customerStatus = parsed.data.customer_status;
    }
    if (
      parsed.data.customer_ref !== undefined &&
      parsed.data.customer_ref !== row.customerRef
    ) {
      patch.customerRef = parsed.data.customer_ref;
    }
    const current = Object.keys(patch).length === 0 ? row : null;
    let updated = current;
    if (updated === null) {
      const r = updateCustomerWithin(db, id, row.version, patch, now);
      if (!r.ok)
        return fail(412, "precondition-failed", "the hostname has changed");
      updated = r.row;
    }
    const view = hostnameView(updated, latestCheckId(db, id));
    return json(view, view.etag);
  });
}

/** Newest first, each with its diff against the check before it. */
export function checksApi(
  db: Db,
  call: Extract<ApiCall, { route: "hostnames.checks" }>
): ApiReply {
  if (getHostname(db, call.id) === null) return notFound();
  const rows = db
    .exec(
      `SELECT ${CHECK_COLUMNS} FROM checks WHERE hostname_id = ? ${call.after ? "AND id < ?" : ""}
        ORDER BY id DESC LIMIT ?`,
      ...(call.after
        ? [call.id, call.after.id, call.limit + 1]
        : [call.id, call.limit + 1])
    )
    .map(parseCheckRow);
  const items = rows.slice(0, call.limit);
  const last = items.at(-1);
  return json({
    items: items.map((row, i) => checkView(row, rows[i + 1] ?? null)),
    next_cursor:
      rows.length > call.limit && last
        ? encodeCursor({ createdAt: 0, id: last.id })
        : null
  });
}

/** Oldest first: the hostname's timeline. */
export function eventsApi(
  db: Db,
  call: Extract<ApiCall, { route: "hostnames.events" }>
): ApiReply {
  if (getHostname(db, call.id) === null) return notFound();
  const rows = db
    .exec(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE hostname_id = ? ${call.after ? "AND id > ?" : ""}
        ORDER BY id LIMIT ?`,
      ...(call.after
        ? [call.id, call.after.id, call.limit + 1]
        : [call.id, call.limit + 1])
    )
    .map(parseEventRow);
  const items = rows.slice(0, call.limit);
  const last = items.at(-1);
  return json({
    items: items.map(eventView),
    next_cursor:
      rows.length > call.limit && last
        ? encodeCursor({ createdAt: 0, id: last.id })
        : null
  });
}

// -------------------------------------------------------------------- sweeps

export function getSweepApi(db: Db, id: number): ApiReply {
  const s = getSweep(db, id);
  return s === null
    ? notFound()
    : json(sweepView(s), sweepEtag(s.id, s.etagSeq));
}

/**
 * §14: POST /sweeps/{id}/acknowledge. If-Match against
 * "sweep.<id>.<etagSeq>", in the write's transaction, so an operator
 * acknowledges only the halt they saw.
 */
export function acknowledgeSweepApi(
  db: Db,
  id: number,
  ifMatch: string | null,
  now: number
): ApiReply {
  return db.transaction(() => {
    const s = getSweep(db, id);
    if (s === null) return notFound();
    const pre = checkIfMatch(ifMatch, sweepEtag(s.id, s.etagSeq));
    if (pre === "precondition-required")
      return fail(428, "precondition-required", "If-Match is required");
    if (pre === "invalid")
      return fail(400, "invalid-request", IF_MATCH_SYNTAX_DETAIL);
    if (pre === "precondition-failed")
      return fail(412, "precondition-failed", "the sweep has changed");
    const r = acknowledgeSweepWithin(db, id, now);
    if (r.status === "not-found") return notFound();
    if (r.status === "not-halted")
      return fail(409, "conflict", "the sweep is not halted", {
        reason: "not-halted"
      });
    const after = getSweep(db, id)!;
    return json(sweepView(after), sweepEtag(after.id, after.etagSeq));
  });
}

// --------------------------------------------------------------- rate limits

export type RateKind = "check-request" | "sweep-start";

const LIMITS = {
  "check-request": RATE_LIMIT_CHECK_REQUESTS,
  "sweep-start": RATE_LIMIT_SWEEP_STARTS
};

/**
 * §17: counts every attempt, refused or not, so probing unknown ids is
 * limited too. Returns a 429 reply, or null when the request may go on.
 */
export function consumeRateLimit(
  db: Db,
  kind: RateKind,
  now: number
): ApiReply | null {
  const r = consumeRate(db, kind, now);
  if (r.allowed) return null;
  return fail(
    429,
    "rate-limited",
    `too many requests; retry in ${r.retryAfterSeconds} s`,
    {},
    { "retry-after": String(r.retryAfterSeconds) }
  );
}

/**
 * The decision behind consumeRateLimit, shared with the chat tools so a
 * sweep the model starts counts against the same limit (§15, §17).
 */
export function consumeRate(
  db: Db,
  kind: RateKind,
  now: number
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  return db.transaction(() => {
    const limit = LIMITS[kind];
    db.exec(
      "DELETE FROM rate_events WHERE kind = ? AND at <= ?",
      kind,
      now - limit.windowMs
    );
    const times = db
      .exec<{ at: number }>("SELECT at FROM rate_events WHERE kind = ?", kind)
      .map((r) => r.at);
    const decision = rateLimit(times, limit, now);
    if (!decision.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(decision.retryAfterMs / 1000))
      };
    }
    db.exec("INSERT INTO rate_events (kind, at) VALUES (?, ?)", kind, now);
    return { allowed: true };
  });
}

// ------------------------------------------------------------------- helpers

function latestCheckId(db: Db, hostnameId: number): number | null {
  return (
    db.exec<{ id: number }>(
      "SELECT MAX(id) AS id FROM checks WHERE hostname_id = ?",
      hostnameId
    )[0]?.id ?? null
  );
}

function latestCheck(db: Db, hostnameId: number) {
  const raw = db.exec(
    `SELECT ${CHECK_COLUMNS} FROM checks WHERE hostname_id = ? ORDER BY id DESC LIMIT 1`,
    hostnameId
  )[0];
  return raw === undefined ? null : parseCheckRow(raw);
}

export { json as jsonReply, fail as problemReply };
