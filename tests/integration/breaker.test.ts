// The circuit breaker (DESIGN §14) on real Durable Object SQLite: a sweep
// in which at least 5 rows and 30% of the sweep stop routing to us
// (routes_to_us yes to no) halts, records it in sweep_events, starts no
// more checks and refuses a new sweep until the operator acknowledges it
// with If-Match. No AI binding; DoH answers are synthetic.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiReply } from "../../src/agent/api";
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
import {
  createSweep,
  getSweep,
  haltedSweepId,
  listSweepEvents,
  listSweepItems,
  markItemRequested,
  refreshSweep
} from "../../src/agent/sweeps";
import { checkInstanceId } from "../../src/core/check-plan";
import type { DnsEvidence } from "../../src/core/routes";
import type { SweepAgent } from "../../src/server";

const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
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

afterEach(() => {
  vi.restoreAllMocks();
});

async function inAgent<R>(
  name: string,
  fn: (agent: SweepAgent, db: Db) => R | Promise<R>
): Promise<R> {
  const stub = await getAgentByName(env.SweepAgent, name);
  return runInDurableObject(stub, (agent: SweepAgent, state) =>
    fn(agent, storageDb(state.storage))
  );
}

const host = (i: number) => `h${i}.customer-x.com`;

/**
 * `n` active rows. `routing` "yes" sets each row's earlier routing answer
 * (a field set by an earlier check, not a state), so a not-routing check
 * is a yes-to-no flip; null leaves them with no earlier answer.
 */
function setup(db: Db, n: number, routing: "yes" | null = "yes"): number[] {
  putSettings(db, SETTINGS, null, T0);
  const r = importHostnames(
    db,
    Array.from({ length: n }, (_, i) => ({
      hostname: host(i),
      customer_status: "active"
    })),
    "user",
    T0
  );
  if (!r.ok || r.results.some((x) => !x.ok))
    throw new Error("setup import failed");
  if (routing !== null) db.exec("UPDATE hostnames SET routes_to_us = 'yes'");
  return Array.from({ length: n }, (_, i) => getLiveHostname(db, host(i))!.id);
}

/** A check for this sweep's item (or for no sweep), recorded as CheckWorkflow would. */
function record(
  db: Db,
  sweepId: number | null,
  id: number,
  dns: DnsEvidence,
  at: number
) {
  const row = getHostname(db, id)!;
  const gen = bumpGeneration(db, id, row.generation, at)!;
  if (sweepId !== null) markItemRequested(db, sweepId, id, gen);
  return recordCheck(
    db,
    {
      hostnameId: id,
      generation: gen,
      sweepId,
      startedAt: at,
      finishedAt: at,
      collected: {
        kind: "evidence",
        dns,
        ns: { domain: "customer-x.com", nameservers: [] },
        lookups: []
      }
    },
    at
  );
}

function newSweep(db: Db): number {
  const c = createSweep(db, "user", T0);
  if (c.status !== "created") throw new Error(`sweep not created: ${c.status}`);
  return c.sweepId;
}

describe("the breaker trips on yes -> no flips (§14)", () => {
  it("mass change halts the sweep: at the 5th flip of 12, with a sweep_events row", async () => {
    await inAgent("br-mass", (_a, db) => {
      const ids = setup(db, 12);
      const sweepId = newSweep(db);

      for (const [i, id] of ids.slice(0, 4).entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(getSweep(db, sweepId)).toMatchObject({
        haltedReason: null,
        finishedAt: null,
        flipped: 4
      });
      expect(listSweepEvents(db, sweepId)).toEqual([]);

      record(db, sweepId, ids[4], NXDOMAIN, T0 + 10);
      const s = getSweep(db, sweepId)!;
      expect(s).toMatchObject({
        haltedReason: "circuit-breaker",
        finishedAt: T0 + 10,
        flipped: 5,
        acknowledgedAt: null,
        etagSeq: 1
      });
      expect(listSweepEvents(db, sweepId)).toEqual([
        {
          id: expect.any(Number),
          sweepId,
          kind: "breaker-tripped",
          actor: "system",
          flipped: 5,
          total: 12,
          at: T0 + 10
        }
      ]);
      expect(haltedSweepId(db)).toBe(sweepId);

      // No more checks start: the items not done are skipped.
      expect(refreshSweep(db, sweepId, T0 + 11)).toEqual({
        claimed: [],
        finished: true
      });
      const items = listSweepItems(db, sweepId);
      expect(items.filter((i) => i.outcome === "skipped")).toHaveLength(7);
      expect(s.byClass).toMatchObject({ drifted: 5, skipped: 7 });

      // The checks themselves were recorded: the rows did change class.
      expect(getHostname(db, ids[0])!.state).toBe("drifted");
    });
  });

  it("a later flip in a halted sweep does not halt it again", async () => {
    await inAgent("br-once", (_a, db) => {
      const ids = setup(db, 12);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.slice(0, 6).entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(listSweepEvents(db, sweepId)).toHaveLength(1);
      expect(getSweep(db, sweepId)!.etagSeq).toBe(1);
    });
  });

  it("needs 30% of the sweep: 5 of 20 does not halt, 6 of 20 does", async () => {
    await inAgent("br-ratio", (_a, db) => {
      const ids = setup(db, 20);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.slice(0, 5).entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(getSweep(db, sweepId)!.haltedReason).toBeNull();
      record(db, sweepId, ids[5], NXDOMAIN, T0 + 10);
      expect(getSweep(db, sweepId)!.haltedReason).toBe("circuit-breaker");
    });
  });

  it("needs 5 rows: every row of a 4-row sweep flipping does not halt", async () => {
    await inAgent("br-min", (_a, db) => {
      const ids = setup(db, 4);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(getSweep(db, sweepId)).toMatchObject({
        haltedReason: null,
        flipped: 4
      });
      expect(refreshSweep(db, sweepId, T0 + 10).finished).toBe(true);
      expect(haltedSweepId(db)).toBeNull();
    });
  });

  it("rows with no earlier answer do not count", async () => {
    await inAgent("br-first", (_a, db) => {
      const ids = setup(db, 6, null);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(getSweep(db, sweepId)).toMatchObject({
        haltedReason: null,
        flipped: 0
      });
    });
  });

  it("a check outside the sweep (a user's own) does not count", async () => {
    await inAgent("br-outside", (_a, db) => {
      const ids = setup(db, 6);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.entries())
        record(db, null, id, NXDOMAIN, T0 + i + 1);
      expect(getSweep(db, sweepId)).toMatchObject({
        haltedReason: null,
        flipped: 0
      });
    });
  });
});

describe("POST /sweeps/{id}/acknowledge and the halt's effects", () => {
  const api = (
    agent: SweepAgent,
    call: Parameters<SweepAgent["handleApi"]>[0]
  ) => agent.handleApi(call);
  const problem = (r: ApiReply) =>
    r.kind === "problem" ? { status: r.status, slug: r.slug } : r;

  async function halted(name: string): Promise<number> {
    return inAgent(name, (_a, db) => {
      const ids = setup(db, 6);
      const sweepId = newSweep(db);
      for (const [i, id] of ids.slice(0, 5).entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(haltedSweepId(db)).toBe(sweepId);
      return sweepId;
    });
  }

  it('GET /sweeps/{id} carries the ETag "sweep.<id>.<n>", n bumped on halt', async () => {
    const sweepId = await halted("ack-etag");
    const r = await inAgent("ack-etag", (agent) =>
      api(agent, { route: "sweeps.get", id: sweepId })
    );
    expect(r).toMatchObject({
      kind: "json",
      etag: `"sweep.${sweepId}.1"`,
      body: {
        halted_reason: "circuit-breaker",
        flipped: 5,
        acknowledged_at: null
      }
    });
  });

  it("a new sweep is refused with sweep-halted until acknowledged", async () => {
    const sweepId = await halted("ack-refuse");
    const r = await inAgent("ack-refuse", (agent) =>
      api(agent, { route: "sweeps.start" })
    );
    expect(r).toMatchObject({
      kind: "problem",
      status: 409,
      slug: "sweep-halted",
      extensions: { sweep_id: sweepId }
    });
  });

  it("428 without If-Match, 400 for a bare value, 412 for a stale tag", async () => {
    const sweepId = await halted("ack-pre");
    await inAgent("ack-pre", async (agent, db) => {
      const ack = (ifMatch: string | null) =>
        api(agent, { route: "sweeps.acknowledge", id: sweepId, ifMatch });
      expect(problem(await ack(null))).toEqual({
        status: 428,
        slug: "precondition-required"
      });
      expect(problem(await ack(`sweep.${sweepId}.1`))).toEqual({
        status: 400,
        slug: "invalid-request"
      });
      // The tag from before the halt: the operator has not seen the halt.
      expect(problem(await ack(`"sweep.${sweepId}.0"`))).toEqual({
        status: 412,
        slug: "precondition-failed"
      });
      expect(getSweep(db, sweepId)!.acknowledgedAt).toBeNull();
      expect(listSweepEvents(db, sweepId).map((e) => e.kind)).toEqual([
        "breaker-tripped"
      ]);
    });
  });

  it("acknowledging bumps the ETag, writes a sweep_events row, and lets a sweep start", async () => {
    const sweepId = await halted("ack-ok");
    await inAgent("ack-ok", async (agent, db) => {
      const r = await api(agent, {
        route: "sweeps.acknowledge",
        id: sweepId,
        ifMatch: `"sweep.${sweepId}.1"`
      });
      expect(r).toMatchObject({
        kind: "json",
        status: 200,
        etag: `"sweep.${sweepId}.2"`,
        body: { halted_reason: "circuit-breaker" }
      });
      expect(getSweep(db, sweepId)!.acknowledgedAt).not.toBeNull();
      expect(listSweepEvents(db, sweepId)).toMatchObject([
        { kind: "breaker-tripped", actor: "system" },
        { kind: "acknowledged", actor: "user", flipped: 5, total: 6 }
      ]);
      expect(haltedSweepId(db)).toBeNull();

      // The old tag is now stale; the current one finds nothing to acknowledge.
      expect(
        problem(
          await api(agent, {
            route: "sweeps.acknowledge",
            id: sweepId,
            ifMatch: `"sweep.${sweepId}.1"`
          })
        )
      ).toEqual({ status: 412, slug: "precondition-failed" });
      expect(
        await api(agent, {
          route: "sweeps.acknowledge",
          id: sweepId,
          ifMatch: `"sweep.${sweepId}.2"`
        })
      ).toMatchObject({
        kind: "problem",
        status: 409,
        extensions: { reason: "not-halted" }
      });

      expect(createSweep(db, "user", T0 + 100)).toMatchObject({
        status: "created"
      });
    });
  });

  it("acknowledging a sweep that is not halted is 409; an unknown sweep is 404", async () => {
    await inAgent("ack-none", async (agent, db) => {
      setup(db, 1);
      const sweepId = newSweep(db);
      expect(
        await api(agent, {
          route: "sweeps.acknowledge",
          id: sweepId,
          ifMatch: `"sweep.${sweepId}.0"`
        })
      ).toMatchObject({ kind: "problem", status: 409 });
      expect(
        await api(agent, {
          route: "sweeps.acknowledge",
          id: 999,
          ifMatch: '"sweep.999.0"'
        })
      ).toMatchObject({ kind: "problem", status: 404 });
    });
  });
});

describe("end to end through CheckWorkflow", () => {
  /** Every name resolves to an address outside our ranges: routing "no". */
  function mockDohNotRouting() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(new Request(input as RequestInfo, init).url);
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type")!;
      const code = { A: 1, AAAA: 28, NS: 2, CNAME: 5 }[type]!;
      const base = { TC: false, Question: [{ name, type: code }] };
      if (type === "NS")
        return Response.json({
          ...base,
          Status: 0,
          Answer: [{ name, type: 2, TTL: 60, data: "ns1.dns-host.net." }]
        });
      if (type === "A")
        return Response.json({
          ...base,
          Status: 0,
          Answer: [{ name, type: 1, TTL: 60, data: "23.45.137.206" }]
        });
      return Response.json({ ...base, Status: 0 });
    });
  }

  it("a CheckWorkflow for an item the halt skipped finishes afterwards: check stored, sweep unchanged", async () => {
    mockDohNotRouting();
    const name = "br-late";
    const { sweepId, lateId, gen, before } = await inAgent(name, (_a, db) => {
      const ids = setup(db, 12);
      const sweepId = newSweep(db);
      // Item 5 is in flight: its generation is requested, its run not started.
      const lateId = ids[5];
      const gen = bumpGeneration(db, lateId, 0, T0)!;
      markItemRequested(db, sweepId, lateId, gen);
      for (const [i, id] of ids.slice(0, 5).entries())
        record(db, sweepId, id, NXDOMAIN, T0 + i + 1);
      expect(haltedSweepId(db)).toBe(sweepId);
      const item = listSweepItems(db, sweepId).find(
        (i) => i.hostnameId === lateId
      )!;
      expect(item.outcome).toBe("skipped");
      return { sweepId, lateId, gen, before: getSweep(db, sweepId)! };
    });

    // The run that was in flight now finishes; its check is a yes -> no flip.
    const instanceId = checkInstanceId(name, lateId, gen);
    await inAgent(name, (agent) =>
      agent.runWorkflow(
        "CHECK_WORKFLOW",
        { hostnameId: lateId, generation: gen, sweepId },
        { id: instanceId }
      )
    );
    await vi.waitFor(
      async () => {
        const status = await (
          await env.CHECK_WORKFLOW.get(instanceId)
        ).status();
        expect(status.status).toBe("complete");
      },
      { timeout: 20_000, interval: 100 }
    );

    await inAgent(name, (_a, db) => {
      // Stored normally, and the row changed class as usual.
      const checks = listChecks(db, lateId);
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        generation: gen,
        sweepId,
        routesToUs: "no"
      });
      expect(getHostname(db, lateId)!.state).toBe("drifted");
      // The sweep stays closed and its counts and ETag do not change.
      const after = getSweep(db, sweepId)!;
      expect(after).toEqual(before);
      expect(
        listSweepItems(db, sweepId).find((i) => i.hostnameId === lateId)
      ).toMatchObject({ outcome: "skipped" });
      // No second breaker-tripped event.
      expect(listSweepEvents(db, sweepId).map((e) => e.kind)).toEqual([
        "breaker-tripped"
      ]);
    });
  });

  it("a sweep where every row stops routing halts and leaves rows unchecked", async () => {
    mockDohNotRouting();
    const name = "br-e2e";
    await inAgent(name, (_a, db) => setup(db, 12));
    const started = await inAgent(name, (agent) => agent.startSweep("user"));
    expect(started).toMatchObject({ status: "started", total: 12 });
    const sweepId = (started as { sweepId: number }).sweepId;

    await vi.waitFor(
      async () => {
        const s = await inAgent(name, (agent) => agent.getSweep(sweepId));
        expect(s?.haltedReason).toBe("circuit-breaker");
      },
      { timeout: 20_000, interval: 100 }
    );
    await inAgent(name, (_a, db) => {
      // At most 5 in flight plus one replacement for each of the 4 checks
      // before the halt were ever requested; the rest never were.
      const neverRequested = db.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM hostnames WHERE generation = 0"
      )[0].n;
      expect(neverRequested).toBeGreaterThanOrEqual(3);
      expect(listSweepEvents(db, sweepId)).toHaveLength(1);
      expect(getSweep(db, sweepId)!.finishedAt).not.toBeNull();
    });
  });
});
