// Approve, cancel and keep (DESIGN §7, §11, §14) and the PATCH that
// cancels an approval, on real Durable Object SQLite through
// SweepAgent.handleApi. No AI binding; DoH answers are synthetic.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiCall, ApiReply } from "../../src/agent/api";
import { recordCheck } from "../../src/agent/checks";
import { storageDb, type Db } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import {
  bumpGeneration,
  getHostname,
  getLiveHostname,
  listChecks,
  putSettings
} from "../../src/agent/repo";
import { EVENT_COLUMNS, parseEventRow } from "../../src/agent/rows";
import type { CustomerStatus } from "../../src/core/classify";
import type { DnsEvidence } from "../../src/core/routes";
import type { SweepAgent } from "../../src/server";

const DAY = 86_400_000;
const TARGET = "customers.saas-provider.com";
const SETTINGS = {
  saasTarget: TARGET,
  apexIps: [],
  graceDaysAbandoned: 7,
  graceDaysCaptive: 1,
  demoMode: false,
  inventorySource: "manual" as const
};
const NXDOMAIN: DnsEvidence = { kind: "nxdomain" };
const ROUTES_TO_US: DnsEvidence = {
  kind: "resolved",
  cnameChain: [TARGET],
  addresses: ["104.16.5.5"]
};

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every DoH question answers NXDOMAIN, for checks the routes request. */
function mockDohNxdomain() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input as RequestInfo, init).url);
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    const code = { A: 1, AAAA: 28, NS: 2, CNAME: 5 }[type]!;
    const base = {
      TC: false,
      RD: true,
      RA: true,
      AD: false,
      CD: false,
      Question: [{ name, type: code }]
    };
    if (type === "NS")
      return Response.json({
        ...base,
        Status: 0,
        Answer: [{ name, type: 2, TTL: 60, data: "ns1.dns-host.net." }]
      });
    return Response.json({
      ...base,
      Status: 3,
      Authority: [
        {
          name: "com",
          type: 6,
          TTL: 900,
          data: "a.gtld-servers.net. nstld.verisign-grs.com. 1 1800 900 604800 900"
        }
      ]
    });
  });
}

async function inAgent<R>(
  name: string,
  fn: (agent: SweepAgent, db: Db) => R | Promise<R>
): Promise<R> {
  const stub = await getAgentByName(env.SweepAgent, name);
  return runInDurableObject(stub, (agent: SweepAgent, state) =>
    fn(agent, storageDb(state.storage))
  );
}

/** A row with one recorded check, so it has a class (§6). */
function classed(
  db: Db,
  hostname: string,
  status: CustomerStatus,
  dns: DnsEvidence,
  settings = SETTINGS
): number {
  if (db.exec("SELECT 1 FROM settings").length === 0)
    putSettings(db, settings, null, Date.now());
  const r = importHostnames(
    db,
    [{ hostname, customer_status: status }],
    "user",
    Date.now()
  );
  if (!r.ok || !r.results[0].ok) throw new Error("setup import failed");
  const row = getLiveHostname(db, hostname)!;
  const gen = bumpGeneration(db, row.id, row.generation, Date.now())!;
  const at = Date.now();
  recordCheck(
    db,
    {
      hostnameId: row.id,
      generation: gen,
      sweepId: null,
      startedAt: at,
      finishedAt: at,
      collected: {
        kind: "evidence",
        dns,
        ns: { domain: hostname, nameservers: [] },
        lookups: []
      }
    },
    at
  );
  return row.id;
}

function api(agent: SweepAgent, call: ApiCall): Promise<ApiReply> {
  return agent.handleApi(call);
}

async function etagOf(agent: SweepAgent, id: number): Promise<string> {
  const r = await api(agent, { route: "hostnames.get", id, ifNoneMatch: null });
  if (r.kind !== "json" || r.etag === undefined) throw new Error("no etag");
  return r.etag;
}

const body = (r: ApiReply) =>
  (r.kind === "json" ? r.body : null) as Record<string, unknown> | null;
const problem = (r: ApiReply) =>
  r.kind === "problem"
    ? { status: r.status, slug: r.slug, ...(r.extensions ?? {}) }
    : { status: r.kind === "json" ? r.status : 304 };

function events(db: Db, id: number) {
  return db
    .exec(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE hostname_id = ? ORDER BY id`,
      id
    )
    .map(parseEventRow);
}

/** A halted, unacknowledged sweep (§14), as the breaker leaves one. */
function haltASweep(db: Db): number {
  const now = Date.now();
  return db.exec<{ id: number }>(
    `INSERT INTO sweeps (started_at, finished_at, requested_by, total, halted_reason, etag_seq)
     VALUES (?, ?, 'system', 0, 'circuit-breaker', 1) RETURNING id`,
    now,
    now
  )[0].id;
}

/**
 * An approved row taken to `releasing` the way ReleaseWorkflow does it:
 * prepare, then the final check. Only the grace period is shortened.
 */
function toReleasing(agent: SweepAgent, db: Db, id: number): void {
  db.exec(
    "UPDATE hostnames SET release_after = ? WHERE id = ?",
    Date.now() - 1000,
    id
  );
  const prepared = agent.prepareRelease(id, getHostname(db, id)!.generation);
  if (prepared.status !== "ready") throw new Error("not ready");
  const at = Date.now();
  const final = agent.recordFinalCheck({
    hostnameId: id,
    generation: prepared.generation,
    startedAt: at,
    finishedAt: at,
    collected: {
      kind: "evidence",
      dns: NXDOMAIN,
      ns: { domain: "customer-a.com", nameservers: [] },
      lookups: []
    }
  });
  if (final.status !== "releasing") throw new Error(final.status);
}

async function approve(agent: SweepAgent, id: number) {
  return api(agent, {
    route: "hostnames.approve",
    id,
    ifMatch: await etagOf(agent, id)
  });
}

describe("approve: PUT /hostnames/{id}/release-approval", () => {
  it("approves a releasable row, citing the latest check, with the grace period", async () => {
    await inAgent("ap-ok", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      expect(getHostname(db, id)!.state).toBe("abandoned");
      const r = await approve(agent, id);
      expect(r).toMatchObject({
        kind: "json",
        status: 200,
        body: { state: "approved", approved_from: "abandoned" }
      });
      const b = body(r)!;
      // 7 days for abandoned (§14), measured from the approval itself.
      expect((b.release_after as number) - (b.updated_at as number)).toBe(
        7 * DAY
      );
      expect(r.kind === "json" && r.etag).toBe(b.etag);
      const latest = listChecks(db, id)[0];
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "abandoned",
        toState: "approved",
        actor: "user",
        reason: "approved",
        checkId: latest.id,
        keptUntil: null
      });
    });
  });

  it("captive: 1 day; demo mode: 60 seconds", async () => {
    await inAgent("ap-grace", async (agent, db) => {
      const id = classed(db, "c.customer-a.com", "churned", ROUTES_TO_US);
      expect(getHostname(db, id)!.state).toBe("captive");
      const b = body(await approve(agent, id))!;
      expect((b.release_after as number) - (b.updated_at as number)).toBe(DAY);
    });
    await inAgent("ap-demo", async (agent, db) => {
      const id = classed(db, "d.customer-a.com", "churned", NXDOMAIN, {
        ...SETTINGS,
        demoMode: true
      });
      const b = body(await approve(agent, id))!;
      expect((b.release_after as number) - (b.updated_at as number)).toBe(
        60_000
      );
    });
  });

  it("a non-demo approval never gets a release_after under 1 day", async () => {
    await inAgent("ap-floor", async (agent, db) => {
      const ids = [
        classed(db, "a.customer-a.com", "churned", NXDOMAIN),
        classed(db, "b.customer-a.com", "churned", ROUTES_TO_US)
      ];
      for (const id of ids) {
        const b = body(await approve(agent, id))!;
        expect(
          (b.release_after as number) - (b.updated_at as number)
        ).toBeGreaterThanOrEqual(DAY);
      }
    });
  });

  it("428 without If-Match, 412 on a stale tag, 404 for no row", async () => {
    await inAgent("ap-pre", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      expect(
        problem(
          await api(agent, { route: "hostnames.approve", id, ifMatch: null })
        )
      ).toMatchObject({ status: 428 });
      // The tag from before the check: evidence the user has not seen.
      expect(
        problem(
          await api(agent, {
            route: "hostnames.approve",
            id,
            ifMatch: `"${id}.1.0"`
          })
        )
      ).toMatchObject({ status: 412, slug: "precondition-failed" });
      expect(
        problem(
          await api(agent, {
            route: "hostnames.approve",
            id: 999,
            ifMatch: '"999.1.0"'
          })
        )
      ).toMatchObject({ status: 404 });
      expect(getHostname(db, id)!.state).toBe("abandoned");
    });
  });

  it("drifted is never releasable (§16.3); healthy is not either", async () => {
    await inAgent("ap-drifted", async (agent, db) => {
      const drifted = classed(db, "x.customer-a.com", "active", NXDOMAIN);
      const healthy = classed(db, "y.customer-a.com", "active", ROUTES_TO_US);
      expect(getHostname(db, drifted)!.state).toBe("drifted");
      expect(problem(await approve(agent, drifted))).toMatchObject({
        status: 409,
        slug: "invalid-transition"
      });
      const r = await approve(agent, drifted);
      expect(r.kind === "problem" && r.detail).toMatch(/never releasable/);
      expect(problem(await approve(agent, healthy))).toMatchObject({
        status: 409,
        slug: "invalid-transition"
      });
      expect(events(db, drifted).map((e) => e.toState)).not.toContain(
        "approved"
      );
    });
  });

  it("409 sweep-halted while any sweep is halted; cancel and keep stay allowed", async () => {
    await inAgent("ap-halted", async (agent, db) => {
      const before = classed(db, "a.customer-a.com", "churned", NXDOMAIN);
      const other = classed(db, "b.customer-a.com", "churned", NXDOMAIN);
      const kept = classed(db, "c.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, before);
      const sweepId = haltASweep(db);

      expect(problem(await approve(agent, other))).toMatchObject({
        status: 409,
        slug: "sweep-halted",
        sweep_id: sweepId
      });
      expect(getHostname(db, other)!.state).toBe("abandoned");

      const cancel = await api(agent, {
        route: "hostnames.cancel",
        id: before,
        ifMatch: await etagOf(agent, before)
      });
      expect(cancel).toMatchObject({
        status: 200,
        body: { state: "abandoned" }
      });
      const keep = await api(agent, {
        route: "hostnames.keep",
        id: kept,
        ifMatch: await etagOf(agent, kept),
        body: { days: 30 }
      });
      expect(keep).toMatchObject({ status: 200, body: { state: "kept" } });
    });
  });

  it("a new approval resets release_failures", async () => {
    await inAgent("ap-reset", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      // A count left from an earlier approval (set as the release path would).
      db.exec("UPDATE hostnames SET release_failures = 3 WHERE id = ?", id);
      const r = await approve(agent, id);
      expect(body(r)).toMatchObject({ state: "approved", release_failures: 0 });
      expect(getHostname(db, id)!.releaseFailures).toBe(0);
    });
  });
});

describe("cancel: DELETE /hostnames/{id}/release-approval", () => {
  it("returns the row to exactly approved_from and clears the approval", async () => {
    await inAgent("ca-ok", async (agent, db) => {
      const id = classed(db, "c.customer-a.com", "churned", ROUTES_TO_US);
      await approve(agent, id);
      const r = await api(agent, {
        route: "hostnames.cancel",
        id,
        ifMatch: await etagOf(agent, id)
      });
      expect(body(r)).toMatchObject({
        state: "captive",
        approved_from: null,
        release_after: null
      });
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "approved",
        toState: "captive",
        actor: "user",
        reason: "cancelled"
      });
    });
  });

  it("resets release_failures", async () => {
    await inAgent("ca-reset", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      db.exec("UPDATE hostnames SET release_failures = 2 WHERE id = ?", id);
      const r = await api(agent, {
        route: "hostnames.cancel",
        id,
        ifMatch: await etagOf(agent, id)
      });
      expect(body(r)).toMatchObject({
        state: "abandoned",
        release_failures: 0
      });
    });
  });

  it("409 when there is no approval; 412 on a stale tag", async () => {
    await inAgent("ca-refuse", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      expect(
        problem(
          await api(agent, {
            route: "hostnames.cancel",
            id,
            ifMatch: await etagOf(agent, id)
          })
        )
      ).toMatchObject({ status: 409, slug: "invalid-transition" });
      const stale = await etagOf(agent, id);
      await approve(agent, id);
      expect(
        problem(
          await api(agent, { route: "hostnames.cancel", id, ifMatch: stale })
        )
      ).toMatchObject({ status: 412 });
      expect(getHostname(db, id)!.state).toBe("approved");
    });
  });
});

describe("keep: PUT /hostnames/{id}/keep", () => {
  it("stores the review time on the row and the event, returns it, and schedules the review", async () => {
    await inAgent("ke-ok", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      const r = await api(agent, {
        route: "hostnames.keep",
        id,
        ifMatch: await etagOf(agent, id),
        body: { days: 30 }
      });
      const b = body(r)!;
      expect(b).toMatchObject({ state: "kept" });
      expect((b.kept_until as number) - (b.updated_at as number)).toBe(
        30 * DAY
      );
      expect(getHostname(db, id)!.keptUntil).toBe(b.kept_until);
      expect(events(db, id).at(-1)).toMatchObject({
        toState: "kept",
        actor: "user",
        reason: "kept",
        keptUntil: b.kept_until
      });
      const review = agent
        .getSchedules()
        .filter((s) => s.callback === "reviewKept");
      expect(review).toHaveLength(1);
      expect(review[0].payload).toEqual({
        hostnameId: id,
        keptUntil: b.kept_until
      });
      expect(review[0].time).toBe(Math.floor((b.kept_until as number) / 1000));
    });
  });

  it.each([
    [{ days: 0 }],
    [{ days: 366 }],
    [{ days: 1.5 }],
    [{ days: "7" }],
    [{}],
    [{ days: 7, until: 1 }],
    [[7]]
  ])("400 for %j", async (b) => {
    await inAgent(`ke-bad-${JSON.stringify(b)}`, async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      const r = await api(agent, {
        route: "hostnames.keep",
        id,
        ifMatch: await etagOf(agent, id),
        body: b
      });
      expect(problem(r)).toMatchObject({
        status: 400,
        slug: "invalid-request"
      });
      expect(getHostname(db, id)!.state).toBe("abandoned");
    });
  });

  it("a releasing row cannot be kept (409)", async () => {
    await inAgent("ke-releasing", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      toReleasing(agent, db, id);
      expect(
        problem(
          await api(agent, {
            route: "hostnames.keep",
            id,
            ifMatch: await etagOf(agent, id),
            body: { days: 7 }
          })
        )
      ).toMatchObject({ status: 409, slug: "invalid-transition" });
    });
  });

  it("the events table refuses kept_until on any event but a keep", async () => {
    await inAgent("ke-check", (_a, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      expect(() =>
        db.exec(
          `INSERT INTO events (hostname_id, generation, from_state, to_state, actor, reason, check_id, kept_until, at)
           VALUES (?, 1, 'abandoned', 'approved', 'user', 'approved', NULL, 1, 1)`,
          id
        )
      ).toThrow(/CHECK/);
    });
  });
});

describe("reviewKept: the review date", () => {
  it("kept -> unknown by the schedule actor, then a check is requested", async () => {
    mockDohNxdomain();
    await inAgent("rk-due", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await api(agent, {
        route: "hostnames.keep",
        id,
        ifMatch: await etagOf(agent, id),
        body: { days: 1 }
      });
      // The review time has come (moved back rather than waiting a day).
      const due = Date.now() - 1000;
      db.exec("UPDATE hostnames SET kept_until = ? WHERE id = ?", due, id);
      const genBefore = getHostname(db, id)!.generation;
      await agent.reviewKept({ hostnameId: id, keptUntil: due });
      const row = getHostname(db, id)!;
      expect(row.state).toBe("unknown");
      expect(row.keptUntil).toBeNull();
      expect(row.generation).toBe(genBefore + 1);
      expect(row.checkRequestedAt).not.toBeNull();
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "kept",
        toState: "unknown",
        actor: "schedule",
        reason: "review-date"
      });
    });
  });

  it("does nothing for a review time the row no longer has, or before it", async () => {
    await inAgent("rk-stale", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      const r = await api(agent, {
        route: "hostnames.keep",
        id,
        ifMatch: await etagOf(agent, id),
        body: { days: 1 }
      });
      const keptUntil = body(r)!.kept_until as number;
      await agent.reviewKept({ hostnameId: id, keptUntil: keptUntil - 5 });
      await agent.reviewKept({ hostnameId: id, keptUntil });
      expect(getHostname(db, id)!.state).toBe("kept");
    });
  });
});

describe("PATCH customer_status on an approved row (§7, §10)", () => {
  it("cancels the approval in the same transaction, citing the latest check, then requests a check", async () => {
    mockDohNxdomain();
    await inAgent("pa-cancel", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      const latest = listChecks(db, id)[0];
      const gen = getHostname(db, id)!.generation;
      const r = await api(agent, {
        route: "hostnames.patch",
        id,
        ifMatch: await etagOf(agent, id),
        body: { customer_status: "active" }
      });
      expect(body(r)).toMatchObject({
        state: "abandoned",
        customer_status: "active",
        approved_from: null,
        release_after: null
      });
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "approved",
        toState: "abandoned",
        actor: "user",
        reason: "customer-status-changed",
        checkId: latest.id
      });
      // The PATCH started one generation, the requested check another.
      expect(getHostname(db, id)!.generation).toBe(gen + 2);
    });
  });

  it("a customer_ref change alone leaves the approval", async () => {
    await inAgent("pa-ref", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      const r = await api(agent, {
        route: "hostnames.patch",
        id,
        ifMatch: await etagOf(agent, id),
        body: { customer_ref: "acct-9" }
      });
      expect(body(r)).toMatchObject({
        state: "approved",
        customer_ref: "acct-9"
      });
    });
  });

  it("a releasing row is refused with 409 release-in-progress", async () => {
    await inAgent("pa-releasing", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      toReleasing(agent, db, id);
      expect(
        problem(
          await api(agent, {
            route: "hostnames.patch",
            id,
            ifMatch: await etagOf(agent, id),
            body: { customer_status: "active" }
          })
        )
      ).toMatchObject({ status: 409, reason: "release-in-progress" });
      expect(getHostname(db, id)!.customerStatus).toBe("churned");
    });
  });
});

describe("import applies a customer change like PATCH (§11)", () => {
  it("a status change on an approved row cancels the approval, then a check is requested", async () => {
    mockDohNxdomain();
    await inAgent("im-cancel", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      const latest = listChecks(db, id)[0];
      const gen = getHostname(db, id)!.generation;
      const r = await api(agent, {
        route: "hostnames.import",
        body: [{ hostname: "gone.customer-a.com", customer_status: "active" }]
      });
      expect(body(r)).toMatchObject({ counts: { updated: 1 } });
      const row = getHostname(db, id)!;
      expect(row).toMatchObject({
        state: "abandoned",
        customerStatus: "active",
        approvedFrom: null,
        releaseAfter: null
      });
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "approved",
        toState: "abandoned",
        reason: "customer-status-changed",
        checkId: latest.id
      });
      // The import started one generation, the requested check another.
      expect(row.generation).toBe(gen + 2);
    });
  });

  it("a releasing row is refused per row; the other rows still apply", async () => {
    await inAgent("im-releasing", async (agent, db) => {
      const id = classed(db, "gone.customer-a.com", "churned", NXDOMAIN);
      await approve(agent, id);
      toReleasing(agent, db, id);
      const r = await api(agent, {
        route: "hostnames.import",
        body: [
          { hostname: "gone.customer-a.com", customer_status: "active" },
          { hostname: "new.customer-b.com" }
        ]
      });
      expect(body(r)).toMatchObject({
        results: [
          { index: 0, error: "release-in-progress" },
          { index: 1, outcome: "created" }
        ],
        counts: { created: 1, refused: 1 }
      });
      expect(getHostname(db, id)!.customerStatus).toBe("churned");
    });
  });
});
