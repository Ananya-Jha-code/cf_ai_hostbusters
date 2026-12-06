// Sweeps and reconcile scheduling (DESIGN §14) on real Durable Object
// SQLite and local Workflows. No AI binding. DoH answers are synthetic,
// built per name by a fetch mock.
import { env } from "cloudflare:workers";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordCheck } from "../../src/agent/checks";
import { storageDb, type Db } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import {
  bumpGeneration,
  getLiveHostname,
  listChecks,
  putSettings
} from "../../src/agent/repo";
import {
  createSweep,
  getSweep,
  listSweepItems,
  markItemRequested,
  refreshSweep
} from "../../src/agent/sweeps";
import type { SweepAgent } from "../../src/server";

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const TARGET = "customers.saas-provider.com";
const SETTINGS = {
  saasTarget: TARGET,
  apexIps: [],
  graceDaysAbandoned: 7,
  graceDaysCaptive: 1,
  demoMode: false,
  inventorySource: "manual" as const
};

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

function importRows(
  db: Db,
  rows: { hostname: string; customer_status: string }[]
) {
  const r = importHostnames(db, rows, "user", T0);
  if (!r.ok || r.results.some((x) => !x.ok))
    throw new Error("setup import failed");
}

/** Synthetic DoH: the first label of the name picks the behaviour. */
function mockDoh() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input as RequestInfo, init).url);
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    const code = { A: 1, AAAA: 28, NS: 2, CNAME: 5 }[type]!;
    const base = { TC: false, Question: [{ name, type: code }] };
    const soa = {
      name,
      type: 6,
      TTL: 60,
      data: "ns1.dns-host.net. hostmaster.dns-host.net. 1 2 3 4 5"
    };
    if (type === "NS") {
      return Response.json({
        ...base,
        Status: 0,
        Answer: [{ name, type: 2, TTL: 60, data: "ns1.dns-host.net." }]
      });
    }
    const behaviour = name.split(".")[0];
    if (behaviour === "servfail") return Response.json({ ...base, Status: 2 });
    if (behaviour === "target") {
      const answer = [{ name, type: 5, TTL: 60, data: `${TARGET}.` }];
      if (type === "A")
        answer.push({ name: TARGET, type: 1, TTL: 60, data: "104.16.5.5" });
      return Response.json({
        ...base,
        Status: 0,
        Answer: answer,
        ...(type === "AAAA" ? { Authority: [soa] } : {})
      });
    }
    const address = behaviour === "cf" ? "104.16.9.9" : "23.45.137.206";
    if (type === "A")
      return Response.json({
        ...base,
        Status: 0,
        Answer: [{ name, type: 1, TTL: 60, data: address }]
      });
    return Response.json({ ...base, Status: 0, Authority: [soa] });
  });
}

describe("startSweep: end to end", () => {
  it("checks every eligible hostname, five at a time, and summarizes by class", async () => {
    mockDoh();
    const name = "sw-full";
    await inAgent(name, (_a, db) => {
      putSettings(db, SETTINGS, null, T0);
      importRows(db, [
        { hostname: "target.customer-a.com", customer_status: "active" }, // healthy
        { hostname: "other.customer-b.com", customer_status: "active" }, // drifted
        { hostname: "target.customer-c.com", customer_status: "churned" }, // captive
        { hostname: "other.customer-d.com", customer_status: "churned" }, // abandoned
        { hostname: "other.customer-e.com", customer_status: "unknown" }, // watching
        { hostname: "other.customer-f.com", customer_status: "churned" }, // kept: not swept
        { hostname: "cf.customer-g.com", customer_status: "active" }, // healthy (cannot_tell)
        { hostname: "servfail.customer-h.com", customer_status: "active" } // dns_error
      ]);
      const f = getLiveHostname(db, "other.customer-f.com")!;
      db.exec(
        "UPDATE hostnames SET state = 'kept', kept_until = ? WHERE id = ?",
        T0 + 1e9,
        f.id
      );
    });

    const started = await inAgent(name, (agent) => agent.startSweep("user"));
    expect(started).toMatchObject({ status: "started", total: 7 });
    const sweepId = (started as { sweepId: number }).sweepId;

    await vi.waitFor(
      async () => {
        const s = await inAgent(name, (agent) => agent.getSweep(sweepId));
        expect(s?.finishedAt).not.toBeNull();
      },
      { timeout: 20_000, interval: 100 }
    );

    await inAgent(name, (agent, db) => {
      const s = agent.getSweep(sweepId)!;
      expect(s).toMatchObject({
        total: 7,
        checked: 7,
        inFlight: 0,
        pending: 0,
        requestedBy: "user"
      });
      expect(s.byClass).toEqual({
        healthy: 2,
        watching: 1,
        drifted: 1,
        suspect: 0,
        abandoned: 1,
        captive: 1,
        dns_error: 1,
        skipped: 0
      });
      const f = getLiveHostname(db, "other.customer-f.com")!;
      expect(listChecks(db, f.id)).toEqual([]);
      expect(listSweepItems(db, sweepId).every((i) => i.doneAt !== null)).toBe(
        true
      );
    });
  });

  it("never has more than five checks in flight", async () => {
    const name = "sw-limit";
    await using workflows = await introspectWorkflow(env.CHECK_WORKFLOW);
    // Every run fails at load, so nothing is recorded and items stay in flight.
    await workflows.modifyAll(async (m) => {
      await m.mockStepError({ name: "load" }, new Error("held for the test"));
    });
    await inAgent(name, (_a, db) => {
      putSettings(db, SETTINGS, null, T0);
      importRows(
        db,
        Array.from({ length: 8 }, (_, i) => ({
          hostname: `h${i}.customer-x.com`,
          customer_status: "active"
        }))
      );
    });
    const started = await inAgent(name, (agent) => agent.startSweep("user"));
    const s = await inAgent(name, (agent) =>
      agent.getSweep((started as { sweepId: number }).sweepId)
    );
    expect(s).toMatchObject({
      total: 8,
      inFlight: 5,
      pending: 3,
      checked: 0,
      finishedAt: null
    });
  });

  it("refuses a second sweep while one is running, and without settings", async () => {
    await inAgent("sw-refuse", async (agent, db) => {
      expect(await agent.startSweep("user")).toEqual({ status: "no-settings" });
      putSettings(db, SETTINGS, null, T0);
      importRows(db, [
        { hostname: "h.customer-x.com", customer_status: "active" }
      ]);
      const first = createSweep(db, "user", T0);
      expect(first).toMatchObject({ status: "created" });
      expect(await agent.startSweep("user")).toEqual({
        status: "already-running",
        sweepId: (first as { sweepId: number }).sweepId
      });
    });
  });

  it("an empty inventory finishes at once", async () => {
    await inAgent("sw-empty", async (agent, db) => {
      putSettings(db, SETTINGS, null, T0);
      const r = await agent.startSweep("user");
      expect(r).toMatchObject({ status: "started", total: 0 });
      expect(agent.getSweep((r as { sweepId: number }).sweepId)).toMatchObject({
        total: 0,
        checked: 0
      });
      expect(
        agent.getSweep((r as { sweepId: number }).sweepId)!.finishedAt
      ).not.toBeNull();
    });
  });
});

describe("refreshSweep: items", () => {
  function sweepWithOneItem(db: Db) {
    putSettings(db, SETTINGS, null, T0);
    importRows(db, [
      { hostname: "h.customer-x.com", customer_status: "churned" }
    ]);
    const row = getLiveHostname(db, "h.customer-x.com")!;
    const created = createSweep(db, "user", T0) as { sweepId: number };
    const claimed = refreshSweep(db, created.sweepId, T0);
    expect(claimed.claimed).toEqual([row.id]);
    const gen = bumpGeneration(db, row.id, row.generation, T0)!;
    markItemRequested(db, created.sweepId, row.id, gen);
    return { sweepId: created.sweepId, row, gen };
  }

  it("a newer check (a user's) satisfies the item", async () => {
    await inAgent("sw-newer", (_a, db) => {
      const { sweepId, row, gen } = sweepWithOneItem(db);
      const newer = bumpGeneration(db, row.id, gen, T0 + 1)!;
      recordCheck(
        db,
        {
          hostnameId: row.id,
          generation: newer,
          sweepId: null,
          startedAt: T0,
          finishedAt: T0,
          collected: {
            kind: "evidence",
            dns: { kind: "nxdomain" },
            ns: { domain: "customer-x.com", nameservers: [] },
            lookups: []
          }
        },
        T0 + 2
      );
      expect(refreshSweep(db, sweepId, T0 + 3)).toEqual({
        claimed: [],
        finished: true
      });
      expect(getSweep(db, sweepId)!.byClass).toMatchObject({ abandoned: 1 });
    });
  });

  it("a row that became kept is skipped", async () => {
    await inAgent("sw-kept", (_a, db) => {
      const { sweepId, row } = sweepWithOneItem(db);
      db.exec(
        "UPDATE hostnames SET state = 'kept', kept_until = ? WHERE id = ?",
        T0 + 1e9,
        row.id
      );
      expect(refreshSweep(db, sweepId, T0 + 3)).toEqual({
        claimed: [],
        finished: true
      });
      expect(getSweep(db, sweepId)!.byClass).toMatchObject({ skipped: 1 });
    });
  });

  it("a claimed item whose request never happened is claimed again after 5 minutes", async () => {
    await inAgent("sw-reclaim", (_a, db) => {
      putSettings(db, SETTINGS, null, T0);
      importRows(db, [
        { hostname: "h.customer-x.com", customer_status: "churned" }
      ]);
      const created = createSweep(db, "user", T0) as { sweepId: number };
      const [id] = refreshSweep(db, created.sweepId, T0).claimed;
      expect(refreshSweep(db, created.sweepId, T0 + 60_000).claimed).toEqual(
        []
      );
      expect(
        refreshSweep(db, created.sweepId, T0 + 6 * 60_000).claimed
      ).toEqual([id]);
    });
  });
});

describe("scheduling", () => {
  it("a sweep ensures exactly one daily sweep schedule", async () => {
    await inAgent("sch-daily", async (agent, db) => {
      putSettings(db, SETTINGS, null, T0);
      await agent.startSweep("user");
      await agent.startSweep("user");
      const daily = agent
        .getSchedules()
        .filter((s) => s.callback === "dailySweep");
      expect(daily).toHaveLength(1);
      expect(daily[0].type).toBe("cron");
    });
  });

  it("requesting a check schedules one reconcile", async () => {
    mockDoh();
    await inAgent("sch-reconcile", async (agent, db) => {
      putSettings(db, SETTINGS, null, T0);
      importRows(db, [
        { hostname: "a.customer-x.com", customer_status: "active" },
        { hostname: "b.customer-x.com", customer_status: "active" }
      ]);
      await agent.requestCheck(getLiveHostname(db, "a.customer-x.com")!.id);
      await agent.requestCheck(getLiveHostname(db, "b.customer-x.com")!.id);
      expect(
        agent.getSchedules().filter((s) => s.callback === "reconcile")
      ).toHaveLength(1);
    });
  });

  it("reconcile finishes a sweep whose last check was recorded without a pump", async () => {
    await inAgent("sch-pump", async (agent, db) => {
      putSettings(db, SETTINGS, null, T0);
      importRows(db, [
        { hostname: "h.customer-x.com", customer_status: "churned" }
      ]);
      const row = getLiveHostname(db, "h.customer-x.com")!;
      const { sweepId } = createSweep(db, "user", T0) as { sweepId: number };
      refreshSweep(db, sweepId, T0);
      const gen = bumpGeneration(db, row.id, row.generation, Date.now())!;
      markItemRequested(db, sweepId, row.id, gen);
      recordCheck(
        db,
        {
          hostnameId: row.id,
          generation: gen,
          sweepId,
          startedAt: T0,
          finishedAt: T0,
          collected: {
            kind: "evidence",
            dns: { kind: "nxdomain" },
            ns: { domain: "customer-x.com", nameservers: [] },
            lookups: []
          }
        },
        Date.now()
      );
      await agent.reconcile();
      expect(agent.getSweep(sweepId)!.finishedAt).not.toBeNull();
    });
  });
});
