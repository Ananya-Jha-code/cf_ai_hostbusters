import type { HostnameClass } from "./classify";

export type State =
  | "unknown"
  | HostnameClass
  | "approved"
  | "releasing"
  | "released"
  | "kept";

export type Actor = "user" | "model" | "system" | "schedule";

export interface Expected {
  generation: number;
  state: State;
  version: number;
}

export interface RowSnapshot extends Expected {
  approvedFrom: State | null;
  releaseAfter: number | null;
  keptUntil: number | null;
  /** Failed release attempts in a row (§14). */
  releaseFailures: number;
}

export interface TransitionContext {
  now: number;
  reason: string;
  checkId?: number;
  releaseAfter?: number;
  keptUntil?: number;
}

export interface RowUpdate {
  state: State;
  version: number;
  generation: number;
  approvedFrom: State | null;
  releaseAfter: number | null;
  keptUntil: number | null;
  releaseFailures: number;
}

/** The `events` row to write in the same transaction; `id` and `hostname_id` are the caller's. */
export interface EventRow {
  generation: number;
  fromState: State | null;
  toState: State;
  actor: Actor;
  reason: string;
  checkId: number | null;
  /** The review time, on keep events only. */
  keptUntil: number | null;
  at: number;
}

export type TransitionResult =
  | {
      ok: true;
      noop: false;
      where: Expected | null;
      update: RowUpdate;
      event: EventRow;
    }
  | { ok: true; noop: true }
  | { ok: false; error: "invalid-transition" | "stale"; detail: string };

const ALL_STATES: readonly State[] = [
  "unknown",
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive",
  "approved",
  "releasing",
  "released",
  "kept"
];
const CLASSES: readonly State[] = [
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive"
];
/** §7: `drifted` is never releasable (§16.3). */
const RELEASABLE: readonly State[] = ["suspect", "abandoned", "captive"];
const NOT_RELEASABLE: readonly State[] = ["healthy", "watching", "drifted"];

interface Rule {
  name: string;
  from: readonly State[] | "none";
  /** `approvedFrom`: exactly the row's `approved_from`. */
  to: readonly State[] | "approvedFrom";
  actors: readonly Actor[];
  /** Context fields that must be present. */
  requires?: readonly ("checkId" | "releaseAfter" | "keptUntil")[];
  /** The reason must be exactly this. */
  reason?: string;
  /** This row timestamp must have passed. */
  due?: "releaseAfter" | "keptUntil";
  /** `stay`: accepted, but nothing changes. `sameIsNoop`: from === to is a no-op. */
  effect?: "stay" | "sameIsNoop";
  /** approved_from and release_after: set from this change, kept, or cleared (default). */
  approval?: "set" | "keep";
  /** kept_until: set from the context, or cleared (default). */
  kept?: "set";
  /** release_failures: plus one, kept, or reset to 0 (default). */
  failures?: "increment" | "keep";
}

/** DESIGN §7, one entry per row of the table. */
export const TRANSITIONS: readonly Rule[] = [
  {
    name: "create",
    from: "none",
    to: ["unknown"],
    actors: ["user", "model"]
  },
  {
    name: "check recorded",
    from: ["unknown", ...CLASSES],
    to: CLASSES,
    actors: ["system"],
    requires: ["checkId"],
    effect: "sameIsNoop"
  },
  {
    name: "approve",
    from: RELEASABLE,
    to: ["approved"],
    actors: ["user"],
    requires: ["checkId", "releaseAfter"],
    approval: "set"
  },
  {
    name: "re-check in grace: no longer releasable",
    from: ["approved"],
    to: NOT_RELEASABLE,
    actors: ["system"],
    requires: ["checkId"]
  },
  {
    // Before the in-grace no-op below, which matches the same
    // (from, to, actor): the fixed reason picks this one.
    name: "release failed repeatedly",
    from: ["approved"],
    to: "approvedFrom",
    actors: ["system"],
    reason: "release-failed-repeatedly"
  },
  {
    name: "re-check in grace: still releasable",
    from: ["approved"],
    to: RELEASABLE,
    actors: ["system"],
    requires: ["checkId"],
    effect: "stay"
  },
  {
    name: "cancel",
    from: ["approved"],
    to: "approvedFrom",
    actors: ["user"]
  },
  {
    name: "begin release",
    from: ["approved"],
    to: ["releasing"],
    actors: ["system"],
    requires: ["checkId"],
    due: "releaseAfter",
    approval: "keep",
    failures: "keep"
  },
  {
    name: "released",
    from: ["releasing"],
    to: ["released"],
    actors: ["system"],
    requires: ["checkId"]
  },
  {
    name: "release failed",
    from: ["releasing"],
    to: ["approved"],
    actors: ["system"],
    approval: "keep",
    failures: "increment"
  },
  {
    name: "gone upstream",
    from: ALL_STATES.filter((s) => s !== "released"),
    to: ["released"],
    actors: ["system"],
    reason: "gone-upstream"
  },
  {
    name: "keep",
    from: ALL_STATES.filter((s) => s !== "releasing" && s !== "released"),
    to: ["kept"],
    actors: ["user"],
    requires: ["keptUntil"],
    kept: "set"
  },
  {
    name: "review date reached",
    from: ["kept"],
    to: ["unknown"],
    actors: ["schedule"],
    due: "keptUntil"
  },
  {
    // §11 PUT /settings. kept rows keep their review date; releasing is
    // refused by settingsChangeAllowed; released is terminal.
    name: "settings changed",
    from: [...CLASSES, "approved"],
    to: ["unknown"],
    actors: ["user"],
    reason: "settings-changed"
  }
];

/**
 * The only function that changes hostname state (§16.1). Pure: it decides
 * and returns the row update and the event; the caller writes both in one
 * SQL transaction with `UPDATE ... WHERE (generation, state, version) =
 * where`, so a stale caller changes nothing.
 */
export function transition(
  row: RowSnapshot | null,
  to: State,
  actor: Actor,
  expected: Expected | null,
  ctx: TransitionContext
): TransitionResult {
  // Compare-and-set first: a stale caller's view says nothing about the row.
  if (row !== null) {
    if (expected === null)
      return stale("no expected values for an existing row");
    for (const field of ["generation", "state", "version"] as const) {
      if (row[field] !== expected[field]) {
        return stale(
          `${field}: expected ${expected[field]}, row has ${row[field]}`
        );
      }
    }
  }

  const from = row === null ? null : row.state;
  const candidates = TRANSITIONS.filter(
    (r) =>
      (r.from === "none"
        ? from === null
        : from !== null && r.from.includes(from)) &&
      r.actors.includes(actor) &&
      (r.to === "approvedFrom" ? row?.approvedFrom === to : r.to.includes(to))
  );
  if (candidates.length === 0) {
    return invalid(
      `${from ?? "(none)"} -> ${to} by ${actor} is not in the table`
    );
  }

  let firstFailure = "";
  for (const rule of candidates) {
    const failure = unmet(rule, row, ctx);
    if (failure !== null) {
      firstFailure ||= `${rule.name}: ${failure}`;
      continue;
    }
    if (
      rule.effect === "stay" ||
      (rule.effect === "sameIsNoop" && from === to)
    ) {
      return { ok: true, noop: true };
    }
    return accept(rule, row, to, actor, expected, ctx);
  }
  return invalid(firstFailure);
}

function unmet(
  rule: Rule,
  row: RowSnapshot | null,
  ctx: TransitionContext
): string | null {
  for (const field of rule.requires ?? []) {
    if (ctx[field] === undefined) return `${field} is required`;
  }
  if (rule.reason !== undefined && ctx.reason !== rule.reason) {
    return `reason must be "${rule.reason}"`;
  }
  if (rule.due !== undefined) {
    const at = row?.[rule.due];
    if (at === null || at === undefined || at > ctx.now)
      return `${rule.due} has not passed`;
  }
  return null;
}

function accept(
  rule: Rule,
  row: RowSnapshot | null,
  to: State,
  actor: Actor,
  expected: Expected | null,
  ctx: TransitionContext
): TransitionResult {
  const generation = row?.generation ?? 0;
  let approvedFrom: State | null = null;
  let releaseAfter: number | null = null;
  if (rule.approval === "set") {
    approvedFrom = row?.state ?? null;
    releaseAfter = ctx.releaseAfter ?? null;
  } else if (rule.approval === "keep") {
    approvedFrom = row?.approvedFrom ?? null;
    releaseAfter = row?.releaseAfter ?? null;
  }

  const keptUntil = rule.kept === "set" ? (ctx.keptUntil ?? null) : null;
  const failures = row?.releaseFailures ?? 0;
  const releaseFailures =
    rule.failures === "increment"
      ? failures + 1
      : rule.failures === "keep"
        ? failures
        : 0;

  return {
    ok: true,
    noop: false,
    where: expected,
    update: {
      state: to,
      version: row === null ? 1 : row.version + 1,
      generation,
      approvedFrom,
      releaseAfter,
      keptUntil,
      releaseFailures
    },
    event: {
      generation,
      fromState: row?.state ?? null,
      toState: to,
      actor,
      reason: ctx.reason,
      checkId: ctx.checkId ?? null,
      keptUntil,
      at: ctx.now
    }
  };
}

function stale(detail: string): TransitionResult {
  return { ok: false, error: "stale", detail };
}

function invalid(detail: string): TransitionResult {
  return { ok: false, error: "invalid-transition", detail };
}

/**
 * §11: `PUT /settings` is refused (409) while any hostname is `releasing`,
 * since a release in flight was decided under the old settings. Otherwise
 * every row the settings-changed rule allows is reset to `unknown`.
 */
export function settingsChangeAllowed(states: Iterable<State>): boolean {
  for (const state of states) if (state === "releasing") return false;
  return true;
}
