import { describe, expect, it } from "vitest";
import {
  settingsChangeAllowed,
  transition,
  type Actor,
  type Expected,
  type RowSnapshot,
  type State,
  type TransitionContext,
  type TransitionResult
} from "../src/core/transition";

// DESIGN §7. The allowed list below is written out by hand from the §7
// table, independently of the table in src/core/transition.ts, so these
// tests do not just restate the code.

const STATES: State[] = [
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
const CLASSES: State[] = [
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive"
];
const RELEASABLE: State[] = ["suspect", "abandoned", "captive"];
const ACTORS: Actor[] = ["user", "model", "system", "schedule"];

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const CHECK_ID = 42;

// approved and releasing rows in these tests were approved from
// `abandoned`, with release_after in the past. kept rows have kept_until in
// the past. So every time-based condition is met unless a test says not.
const APPROVED_FROM: State = "abandoned";

function rowIn(
  state: State,
  overrides: Partial<RowSnapshot> = {}
): RowSnapshot {
  const inApproval = state === "approved" || state === "releasing";
  return {
    generation: 3,
    state,
    version: 7,
    approvedFrom: inApproval ? APPROVED_FROM : null,
    releaseAfter: inApproval ? NOW - HOUR : null,
    keptUntil: state === "kept" ? NOW - HOUR : null,
    // Two failed attempts so far, so resets and increments are visible.
    releaseFailures: inApproval ? 2 : 0,
    ...overrides
  };
}

function expectedOf(row: RowSnapshot): Expected {
  return { generation: row.generation, state: row.state, version: row.version };
}

/** Every optional field present, so rejections are about the table. */
const FULL_CTX: TransitionContext = {
  now: NOW,
  reason: "gone-upstream",
  checkId: CHECK_ID,
  releaseAfter: NOW + 7 * 24 * HOUR,
  keptUntil: NOW + 30 * 24 * HOUR
};

function run(
  from: State | null,
  to: State,
  actor: Actor,
  ctx: Partial<TransitionContext> = {},
  rowOverrides: Partial<RowSnapshot> = {}
): TransitionResult {
  const row = from === null ? null : rowIn(from, rowOverrides);
  return transition(row, to, actor, row && expectedOf(row), {
    ...FULL_CTX,
    ...ctx
  });
}

type Triple = [State | null, State, Actor];

// §7, row by row, as decided for Milestone 1.
const ALLOWED: Triple[] = [
  // (none) -> unknown: user, model
  [null, "unknown", "user"],
  [null, "unknown", "model"],
  // unknown or any class state -> any class state: system
  ...["unknown", ...CLASSES].flatMap((from) =>
    CLASSES.map((to): Triple => [from as State, to, "system"])
  ),
  // suspect, abandoned, captive -> approved: user
  ...RELEASABLE.map((from): Triple => [from, "approved", "user"]),
  // approved -> healthy, watching, drifted: system (approval cancelled)
  ...["healthy", "watching", "drifted"].map((to): Triple => [
    "approved",
    to as State,
    "system"
  ]),
  // approved -> a releasable class: system (no-op, stays approved)
  ...RELEASABLE.map((to): Triple => ["approved", to, "system"]),
  // approved -> approved_from: user (cancel)
  ["approved", APPROVED_FROM, "user"],
  // approved -> releasing: system
  ["approved", "releasing", "system"],
  // releasing -> released: system
  ["releasing", "released", "system"],
  // releasing -> approved: system
  ["releasing", "approved", "system"],
  // any except released -> released: system (gone-upstream)
  ...STATES.filter((s) => s !== "released").map((from): Triple => [
    from,
    "released",
    "system"
  ]),
  // any except releasing, released -> kept: user
  ...STATES.filter((s) => s !== "releasing" && s !== "released").map(
    (from): Triple => [from, "kept", "user"]
  ),
  // kept -> unknown: schedule
  ["kept", "unknown", "schedule"],
  // any class state or approved -> unknown: user (settings-changed)
  ...[...CLASSES, "approved"].map((from): Triple => [
    from as State,
    "unknown",
    "user"
  ])
];

/**
 * The reason each rule with a fixed reason needs, so that the loops below
 * test the table and not just the reason check.
 */
const reasonFor = ([, to, actor]: Triple) =>
  to === "unknown" && actor === "user" ? "settings-changed" : "gone-upstream";

const key = ([from, to, actor]: Triple) =>
  `${from ?? "(none)"} -> ${to} by ${actor}`;
const ALLOWED_KEYS = new Set(ALLOWED.map(key));

const ALL_TRIPLES: Triple[] = [null, ...STATES].flatMap((from) =>
  STATES.flatMap((to) => ACTORS.map((actor): Triple => [from, to, actor]))
);

function rejected(result: TransitionResult, error = "invalid-transition") {
  expect(result).toMatchObject({ ok: false, error });
  expect(result).not.toHaveProperty("update");
  expect(result).not.toHaveProperty("event");
}

describe("every allowed pair in §7 is accepted", () => {
  it.each(ALLOWED.map((t) => [key(t), t] as const))("%s", (_name, triple) => {
    expect(run(...triple, { reason: reasonFor(triple) }).ok).toBe(true);
  });
});

describe("every other (from, to, actor) is rejected", () => {
  const others = ALL_TRIPLES.filter((t) => !ALLOWED_KEYS.has(key(t)));

  it("covers the whole space", () => {
    expect(ALL_TRIPLES).toHaveLength(12 * 11 * 4);
    expect(others.length + ALLOWED_KEYS.size).toBe(ALL_TRIPLES.length);
  });

  it.each(others.map((t) => [key(t), t] as const))("%s", (_name, triple) => {
    rejected(run(...triple, { reason: reasonFor(triple) }));
  });
});

describe("named rejections", () => {
  it("drifted -> approved, by anyone (§16.3)", () => {
    for (const actor of ACTORS) rejected(run("drifted", "approved", actor));
  });

  it("released -> anything, by anyone (terminal)", () => {
    for (const to of STATES) {
      for (const actor of ACTORS) rejected(run("released", to, actor));
    }
  });

  it("healthy, watching -> approved: not releasable", () => {
    rejected(run("healthy", "approved", "user"));
    rejected(run("watching", "approved", "user"));
  });

  it("releasing -> kept", () => {
    rejected(run("releasing", "kept", "user"));
  });

  it("wrong actor", () => {
    rejected(run("healthy", "drifted", "user")); // system only
    rejected(run("abandoned", "approved", "system")); // user only
    rejected(run("approved", "releasing", "user")); // system only
    rejected(run("healthy", "kept", "schedule")); // user only
    rejected(run("kept", "unknown", "user")); // schedule only
    rejected(run("healthy", "released", "user")); // system only
  });
});

describe("the model actor can only create unknown rows", () => {
  it("creates an unknown row", () => {
    expect(run(null, "unknown", "model")).toMatchObject({ ok: true });
  });

  it("is rejected for every other change", () => {
    for (const [from, to] of ALL_TRIPLES.map(([f, t]) => [f, t] as const)) {
      if (from === null && to === "unknown") continue;
      rejected(run(from, to, "model"));
    }
  });

  it("has no path to approved, releasing, released or kept", () => {
    for (const to of ["approved", "releasing", "released", "kept"] as State[]) {
      for (const from of [null, ...STATES]) rejected(run(from, to, "model"));
    }
  });
});

describe("compare-and-set", () => {
  const row = rowIn("abandoned");
  const ctx = { ...FULL_CTX };

  it("stale version", () => {
    const r = transition(
      row,
      "approved",
      "user",
      { ...expectedOf(row), version: 6 },
      ctx
    );
    rejected(r, "stale");
    expect(r).toMatchObject({ detail: expect.stringMatching(/version/) });
  });

  it("old generation", () => {
    const r = transition(
      row,
      "approved",
      "user",
      { ...expectedOf(row), generation: 2 },
      ctx
    );
    rejected(r, "stale");
    expect(r).toMatchObject({ detail: expect.stringMatching(/generation/) });
  });

  it("state the caller saw is not the row's state", () => {
    const r = transition(
      row,
      "approved",
      "user",
      { ...expectedOf(row), state: "captive" },
      ctx
    );
    rejected(r, "stale");
    expect(r).toMatchObject({ detail: expect.stringMatching(/state/) });
  });

  it("an existing row with no expected values", () => {
    rejected(transition(row, "approved", "user", null, ctx), "stale");
  });

  it("the where clause is the expected values", () => {
    const r = transition(row, "approved", "user", expectedOf(row), ctx);
    expect(r).toMatchObject({ ok: true, where: expectedOf(row) });
  });

  it("a stale no-op is still stale", () => {
    const h = rowIn("healthy");
    const r = transition(
      h,
      "healthy",
      "system",
      { ...expectedOf(h), version: 1 },
      ctx
    );
    rejected(r, "stale");
  });
});

describe("required fields", () => {
  it("approve needs releaseAfter and checkId", () => {
    rejected(run("abandoned", "approved", "user", { releaseAfter: undefined }));
    rejected(run("abandoned", "approved", "user", { checkId: undefined }));
  });

  it("keep needs keptUntil", () => {
    rejected(run("healthy", "kept", "user", { keptUntil: undefined }));
  });

  it("a class change needs checkId", () => {
    rejected(run("healthy", "drifted", "system", { checkId: undefined }));
    rejected(run("approved", "healthy", "system", { checkId: undefined }));
  });

  it("approved -> releasing needs checkId (the final re-check)", () => {
    rejected(run("approved", "releasing", "system", { checkId: undefined }));
  });

  it("releasing -> released needs checkId unless gone-upstream", () => {
    rejected(
      run("releasing", "released", "system", {
        checkId: undefined,
        reason: "verified"
      })
    );
    expect(
      run("releasing", "released", "system", {
        checkId: undefined,
        reason: "gone-upstream"
      })
    ).toMatchObject({ ok: true });
    expect(
      run("releasing", "released", "system", { reason: "verified" })
    ).toMatchObject({ ok: true });
  });
});

describe("time conditions", () => {
  it("approved -> releasing only once release_after has passed", () => {
    rejected(
      run("approved", "releasing", "system", {}, { releaseAfter: NOW + HOUR })
    );
    expect(
      run("approved", "releasing", "system", {}, { releaseAfter: NOW })
    ).toMatchObject({ ok: true });
  });

  it("kept -> unknown only once kept_until has passed", () => {
    rejected(run("kept", "unknown", "schedule", {}, { keptUntil: NOW + HOUR }));
    expect(
      run("kept", "unknown", "schedule", {}, { keptUntil: NOW })
    ).toMatchObject({
      ok: true
    });
  });
});

describe("gone-upstream", () => {
  it("any live state -> released with reason gone-upstream", () => {
    expect(
      run("healthy", "released", "system", {
        checkId: undefined,
        reason: "gone-upstream"
      })
    ).toMatchObject({ ok: true, update: { state: "released" } });
  });

  it("other reasons are rejected", () => {
    for (const reason of ["cleanup", "Gone-Upstream", "gone-upstream ", ""]) {
      rejected(run("healthy", "released", "system", { reason }));
      rejected(run("approved", "released", "system", { reason }));
    }
  });
});

describe("no-ops", () => {
  it("same class: ok, no version bump, no event", () => {
    expect(run("healthy", "healthy", "system")).toEqual({
      ok: true,
      noop: true
    });
  });

  it("approved, re-check gives another releasable class: stays approved", () => {
    // Approved as abandoned; the re-check during grace now says captive.
    expect(run("approved", "captive", "system")).toEqual({
      ok: true,
      noop: true
    });
    expect(run("approved", "abandoned", "system")).toEqual({
      ok: true,
      noop: true
    });
  });
});

describe("updates and events", () => {
  it("creating a row", () => {
    expect(
      transition(null, "unknown", "model", null, {
        now: NOW,
        reason: "import"
      })
    ).toEqual({
      ok: true,
      noop: false,
      where: null,
      update: {
        state: "unknown",
        version: 1,
        generation: 0,
        approvedFrom: null,
        releaseAfter: null,
        keptUntil: null,
        releaseFailures: 0
      },
      event: {
        generation: 0,
        fromState: null,
        toState: "unknown",
        actor: "model",
        reason: "import",
        checkId: null,
        keptUntil: null,
        at: NOW
      }
    });
  });

  it("a class change bumps the version and records the check", () => {
    const r = run("healthy", "drifted", "system", { reason: "check" });
    expect(r).toEqual({
      ok: true,
      noop: false,
      where: { generation: 3, state: "healthy", version: 7 },
      update: {
        state: "drifted",
        version: 8,
        generation: 3,
        approvedFrom: null,
        releaseAfter: null,
        keptUntil: null,
        releaseFailures: 0
      },
      event: {
        generation: 3,
        fromState: "healthy",
        toState: "drifted",
        actor: "system",
        reason: "check",
        checkId: CHECK_ID,
        keptUntil: null,
        at: NOW
      }
    });
  });

  it("approve sets approved_from and release_after", () => {
    expect(run("captive", "approved", "user")).toMatchObject({
      update: {
        state: "approved",
        version: 8,
        approvedFrom: "captive",
        releaseAfter: FULL_CTX.releaseAfter
      },
      event: { fromState: "captive", toState: "approved", actor: "user" }
    });
  });

  it("cancel must target exactly approved_from, and clears the approval", () => {
    const row = { approvedFrom: "suspect" as State };
    expect(run("approved", "suspect", "user", {}, row)).toMatchObject({
      ok: true,
      update: { state: "suspect", approvedFrom: null, releaseAfter: null }
    });
    rejected(run("approved", "abandoned", "user", {}, row));
    rejected(run("approved", "captive", "user", {}, row));
  });

  it("a PATCH of customer status cancels like the user's cancel, citing the latest check", () => {
    expect(
      run("approved", APPROVED_FROM, "user", {
        reason: "customer-status-changed"
      })
    ).toMatchObject({
      ok: true,
      update: { state: APPROVED_FROM, approvedFrom: null, releaseAfter: null },
      event: {
        actor: "user",
        reason: "customer-status-changed",
        checkId: CHECK_ID
      }
    });
  });

  it("automatic cancel clears the approval", () => {
    expect(run("approved", "healthy", "system")).toMatchObject({
      update: { state: "healthy", approvedFrom: null, releaseAfter: null }
    });
  });

  it("approval fields survive releasing, so a failed release returns as it was", () => {
    expect(run("approved", "releasing", "system")).toMatchObject({
      update: {
        state: "releasing",
        approvedFrom: APPROVED_FROM,
        releaseAfter: NOW - HOUR
      }
    });
    expect(
      run("releasing", "approved", "system", { reason: "adapter-failed" })
    ).toMatchObject({
      update: {
        state: "approved",
        approvedFrom: APPROVED_FROM,
        releaseAfter: NOW - HOUR
      }
    });
  });

  it("released clears the approval", () => {
    expect(run("releasing", "released", "system")).toMatchObject({
      update: { state: "released", approvedFrom: null, releaseAfter: null }
    });
  });

  it("keep sets kept_until and clears any approval", () => {
    expect(run("approved", "kept", "user")).toMatchObject({
      update: {
        state: "kept",
        keptUntil: FULL_CTX.keptUntil,
        approvedFrom: null,
        releaseAfter: null
      }
    });
  });

  it("leaving kept clears kept_until", () => {
    expect(run("kept", "unknown", "schedule")).toMatchObject({
      update: { state: "unknown", keptUntil: null }
    });
  });
});

describe("release-failed-repeatedly: the system cancels after failed attempts", () => {
  const reason = "release-failed-repeatedly";

  it("approved -> approved_from: a real change, not the in-grace no-op", () => {
    // checkId present: the "still releasable" no-op rule also matches this
    // (from, to, actor), so the reason must pick the cancel.
    expect(run("approved", APPROVED_FROM, "system", { reason })).toMatchObject({
      ok: true,
      noop: false,
      update: {
        state: APPROVED_FROM,
        version: 8,
        approvedFrom: null,
        releaseAfter: null
      },
      event: { actor: "system", reason, fromState: "approved" }
    });
  });

  it("needs no check id: it follows failed releases, not a check", () => {
    expect(
      run("approved", APPROVED_FROM, "system", { reason, checkId: undefined })
    ).toMatchObject({ ok: true, noop: false, event: { checkId: null } });
  });

  it("the target must be exactly approved_from", () => {
    rejected(
      run("approved", "captive", "system", { reason, checkId: undefined })
    );
  });

  it("another reason with no check id is rejected", () => {
    rejected(
      run("approved", APPROVED_FROM, "system", {
        reason: "adapter-failed",
        checkId: undefined
      })
    );
  });

  it("not by the schedule or model actors", () => {
    rejected(run("approved", APPROVED_FROM, "schedule", { reason }));
    rejected(run("approved", APPROVED_FROM, "model", { reason }));
  });
});

describe("release_failures: failed release attempts in a row", () => {
  it("a failed release adds one, and keeps the approval", () => {
    expect(
      run("releasing", "approved", "system", { reason: "release-failed" })
    ).toMatchObject({
      update: { state: "approved", releaseFailures: 3 }
    });
  });

  it("beginning a release keeps the count", () => {
    expect(run("approved", "releasing", "system")).toMatchObject({
      update: { releaseFailures: 2 }
    });
  });

  it("a successful release resets it", () => {
    expect(run("releasing", "released", "system")).toMatchObject({
      update: { releaseFailures: 0 }
    });
  });

  it("a cancel resets it: the user's, a PATCH's, a re-check's, the cap's", () => {
    expect(run("approved", APPROVED_FROM, "user")).toMatchObject({
      update: { releaseFailures: 0 }
    });
    expect(
      run("approved", APPROVED_FROM, "user", {
        reason: "customer-status-changed"
      })
    ).toMatchObject({ update: { releaseFailures: 0 } });
    expect(run("approved", "drifted", "system")).toMatchObject({
      update: { releaseFailures: 0 }
    });
    expect(
      run("approved", APPROVED_FROM, "system", {
        reason: "release-failed-repeatedly"
      })
    ).toMatchObject({ update: { releaseFailures: 0 } });
  });

  it("a new approval resets it", () => {
    expect(
      run("captive", "approved", "user", {}, { releaseFailures: 4 })
    ).toMatchObject({ update: { releaseFailures: 0 } });
  });
});

describe("events carry kept_until on keep only", () => {
  it("keep: the event has the review time", () => {
    expect(run("captive", "kept", "user")).toMatchObject({
      event: { toState: "kept", keptUntil: FULL_CTX.keptUntil }
    });
  });

  it("any other change: null, even with keptUntil in the context", () => {
    for (const [from, to, actor] of [
      ["captive", "approved", "user"],
      ["kept", "unknown", "schedule"],
      ["approved", "releasing", "system"],
      ["unknown", "healthy", "system"]
    ] as const) {
      const r = run(from, to, actor);
      expect(r.ok && !r.noop && r.event.keptUntil, `${from} -> ${to}`).toBe(
        null
      );
    }
  });
});

describe("settings-changed: reset to unknown (§11 PUT /settings)", () => {
  const ctx = { reason: "settings-changed" };

  it("resets every class state and approved, by the user", () => {
    for (const from of [...CLASSES, "approved"] as State[]) {
      expect(run(from, "unknown", "user", ctx), from).toMatchObject({
        ok: true,
        noop: false,
        update: { state: "unknown", version: 8 },
        event: {
          fromState: from,
          toState: "unknown",
          reason: "settings-changed"
        }
      });
    }
  });

  it("clears the approval fields", () => {
    expect(run("approved", "unknown", "user", ctx)).toMatchObject({
      update: { approvedFrom: null, releaseAfter: null, keptUntil: null }
    });
  });

  it("needs no check id", () => {
    expect(
      run("healthy", "unknown", "user", { ...ctx, checkId: undefined }).ok
    ).toBe(true);
  });

  it("other reasons are rejected", () => {
    for (const reason of ["reset", "Settings-Changed", "gone-upstream", ""]) {
      rejected(run("healthy", "unknown", "user", { reason }));
      rejected(run("approved", "unknown", "user", { reason }));
    }
  });

  it("only the user actor", () => {
    for (const actor of ["model", "system", "schedule"] as Actor[]) {
      rejected(run("healthy", "unknown", actor, ctx));
      rejected(run("approved", "unknown", actor, ctx));
    }
  });

  it("kept, releasing, released and unknown rows are not reset", () => {
    for (const from of [
      "kept",
      "releasing",
      "released",
      "unknown"
    ] as State[]) {
      rejected(run(from, "unknown", "user", ctx));
    }
  });
});

describe("settingsChangeAllowed: 409 while any row is releasing", () => {
  it("allows a change when nothing is releasing", () => {
    expect(settingsChangeAllowed([])).toBe(true);
    expect(settingsChangeAllowed(STATES.filter((s) => s !== "releasing"))).toBe(
      true
    );
  });

  it("refuses while any row is releasing", () => {
    expect(settingsChangeAllowed(["healthy", "releasing", "kept"])).toBe(false);
    expect(settingsChangeAllowed(["releasing"])).toBe(false);
  });
});
