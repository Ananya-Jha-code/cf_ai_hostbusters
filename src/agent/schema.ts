// SweepAgent's SQLite schema (DESIGN §10) and its migrations. migrate()
// runs in the SweepAgent constructor before super(), so it comes before any
// other SQL, including the agents and chat SDKs' own tables. Safe to run
// any number of times: each migration runs once, in a transaction, and
// records its version in hb_schema_version.
//
// Times are INTEGER epoch milliseconds, always bound from JS. Columns that
// hold an enum get a CHECK built from the same Zod enum the app parses with.

import {
  ActorSchema,
  CustomerStatusSchema,
  HostnameClassSchema,
  RouteRuleSchema,
  RoutesToUsSchema,
  StateSchema
} from "../core/schemas";
import type { Db } from "./db";

/** `'a', 'b', …` for a CHECK. The values are our own constants. */
function list(values: readonly string[]): string {
  return values.map((v) => `'${v}'`).join(", ");
}

const STATES = list(StateSchema.options);
const CLASSES = list(HostnameClassSchema.options);
const CUSTOMER = list(CustomerStatusSchema.options);
const ROUTES = list(RoutesToUsSchema.options);
const RULES = list(RouteRuleSchema.options);
const ACTORS = list(ActorSchema.options);

/** One entry per version; never edit a released one, add the next. */
const MIGRATIONS: readonly (readonly string[])[] = [
  // 1: Milestone 2.
  [
    `CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      saas_target TEXT NOT NULL,
      apex_ips_json TEXT NOT NULL,
      grace_days_abandoned INTEGER NOT NULL,
      grace_days_captive INTEGER NOT NULL,
      demo_mode INTEGER NOT NULL CHECK (demo_mode IN (0, 1)),
      inventory_source TEXT NOT NULL CHECK (inventory_source IN ('manual', 'cloudflare')),
      version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE hostnames (
      id INTEGER PRIMARY KEY,
      hostname TEXT NOT NULL,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN (${STATES})),
      version INTEGER NOT NULL,
      customer_ref TEXT,
      customer_status TEXT NOT NULL CHECK (customer_status IN (${CUSTOMER})),
      routes_to_us TEXT CHECK (routes_to_us IN (${ROUTES})),
      not_routing_since INTEGER,
      release_after INTEGER,
      approved_from TEXT CHECK (approved_from IN (${STATES})),
      kept_until INTEGER,
      inventory_ref TEXT,
      consecutive_dns_errors INTEGER NOT NULL DEFAULT 0,
      last_checked_at INTEGER,
      check_requested_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    // Import: one live row per hostname.
    `CREATE UNIQUE INDEX hostnames_live ON hostnames (hostname) WHERE state <> 'released'`,
    // List: cursor paging.
    `CREATE INDEX hostnames_created ON hostnames (created_at, id)`,
    // Sweep and reconcile: what is due or stuck.
    `CREATE INDEX hostnames_state_checked ON hostnames (state, last_checked_at)`,
    // Grace timers.
    `CREATE INDEX hostnames_release_after ON hostnames (release_after) WHERE state = 'approved'`,
    `CREATE TABLE checks (
      id INTEGER PRIMARY KEY,
      hostname_id INTEGER NOT NULL REFERENCES hostnames (id),
      generation INTEGER NOT NULL,
      sweep_id INTEGER,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('evidence', 'dns_error')),
      class TEXT CHECK (class IN (${CLASSES})),
      routes_to_us TEXT CHECK (routes_to_us IN (${ROUTES})),
      rule TEXT CHECK (rule IN (${RULES})),
      evidence_json TEXT NOT NULL,
      findings_json TEXT NOT NULL,
      -- A generation is recorded at most once.
      UNIQUE (hostname_id, generation),
      -- A class, a routing answer and its rule exactly when there is evidence.
      CHECK ((outcome = 'evidence') = (class IS NOT NULL)),
      CHECK ((outcome = 'evidence') = (routes_to_us IS NOT NULL)),
      CHECK ((outcome = 'evidence') = (rule IS NOT NULL))
    )`,
    // History and pruning.
    `CREATE INDEX checks_hostname_started ON checks (hostname_id, started_at)`,
    `CREATE TABLE sweeps (
      id INTEGER PRIMARY KEY,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      requested_by TEXT NOT NULL CHECK (requested_by IN (${ACTORS})),
      total INTEGER NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0,
      by_class_json TEXT NOT NULL DEFAULT '{}',
      halted_reason TEXT
    )`,
    // Latest sweep; summaries.
    `CREATE INDEX sweeps_started ON sweeps (started_at)`,
    // One row per hostname in a sweep, so the fan-out survives eviction.
    `CREATE TABLE sweep_items (
      sweep_id INTEGER NOT NULL REFERENCES sweeps (id),
      hostname_id INTEGER NOT NULL REFERENCES hostnames (id),
      generation INTEGER,
      started_at INTEGER,
      done_at INTEGER,
      outcome TEXT CHECK (outcome IN ('evidence', 'dns_error', 'skipped')),
      PRIMARY KEY (sweep_id, hostname_id)
    )`,
    `CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hostname_id INTEGER NOT NULL REFERENCES hostnames (id),
      generation INTEGER NOT NULL,
      from_state TEXT CHECK (from_state IN (${STATES})),
      to_state TEXT NOT NULL CHECK (to_state IN (${STATES})),
      actor TEXT NOT NULL CHECK (actor IN (${ACTORS})),
      reason TEXT NOT NULL,
      check_id INTEGER REFERENCES checks (id),
      at INTEGER NOT NULL
    )`,
    // Timeline for one hostname; audit tests.
    `CREATE INDEX events_hostname ON events (hostname_id, id)`,
    // Pruning: is this check the evidence behind a state change?
    `CREATE INDEX events_check ON events (check_id) WHERE check_id IS NOT NULL`
  ],
  // 2: the manual inventory adapter (§8). When the hostname was removed
  // from the manual inventory; not a state, which only transition() sets.
  [`ALTER TABLE hostnames ADD COLUMN inventory_removed_at INTEGER`],
  // 3: the class an item ended with, so a sweep's summary does not depend
  // on which check satisfied it (§14 Sweeps).
  [
    `ALTER TABLE sweep_items ADD COLUMN class TEXT CHECK (class IN (${CLASSES}))`
  ],
  // 4: per-visitor rate limits (§17): one row per counted request.
  [
    `CREATE TABLE rate_events (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('check-request', 'sweep-start')),
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX rate_events_kind_at ON rate_events (kind, at)`
  ],
  // 5: chat turns (§17): one row per turn sent to the model, for the
  // hourly and daily limits. Its own table, so rate_events' CHECK stays.
  [
    `CREATE TABLE chat_turns (
      id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX chat_turns_at ON chat_turns (at)`
  ],
  // 6: the circuit breaker (§14). An item whose check moved the row's
  // routing from yes to no; the sweep's ETag counter (bumped on halt and
  // on acknowledge) and acknowledgement; and sweep_events, the audit of
  // sweep-level changes, written in the transaction of the change. Not
  // per hostname, so check pruning (§10) never looks at it.
  [
    `ALTER TABLE sweep_items ADD COLUMN flipped INTEGER NOT NULL DEFAULT 0 CHECK (flipped IN (0, 1))`,
    `ALTER TABLE sweeps ADD COLUMN etag_seq INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE sweeps ADD COLUMN acknowledged_at INTEGER`,
    `CREATE TABLE sweep_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sweep_id INTEGER NOT NULL REFERENCES sweeps (id),
      kind TEXT NOT NULL CHECK (kind IN ('breaker-tripped', 'acknowledged')),
      actor TEXT NOT NULL CHECK (actor IN (${ACTORS})),
      flipped INTEGER NOT NULL,
      total INTEGER NOT NULL,
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX sweep_events_sweep ON sweep_events (sweep_id, id)`
  ],
  // 7: release approval (§7, §14). Failed release attempts in a row, set
  // only through transition(); and the review time on keep events, which
  // the CHECK allows on no other event.
  [
    `ALTER TABLE hostnames ADD COLUMN release_failures INTEGER NOT NULL DEFAULT 0 CHECK (release_failures >= 0)`,
    `ALTER TABLE events ADD COLUMN kept_until INTEGER CHECK (kept_until IS NULL OR to_state = 'kept')`
  ]
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function migrate(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS hb_schema_version (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  )`);
  const current =
    db.exec<{ version: number }>(
      "SELECT version FROM hb_schema_version WHERE id = 1"
    )[0]?.version ?? 0;

  for (let v = current + 1; v <= MIGRATIONS.length; v++) {
    db.transaction(() => {
      for (const statement of MIGRATIONS[v - 1]) db.exec(statement);
      db.exec(
        "INSERT INTO hb_schema_version (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version",
        v
      );
    });
  }
}
