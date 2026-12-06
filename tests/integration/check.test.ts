// recordCheck, requestCheck, CheckWorkflow and stuck-check reconcile
// (DESIGN §14) on real Durable Object SQLite and local Workflows. No AI
// binding; DoH answers come from fixtures through a fetch mock.
import { env } from "cloudflare:workers";
import {
  introspectWorkflow,
  introspectWorkflowInstance,
  runInDurableObject
} from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import githubA from "../fixtures/doh/github.com.A.json";
import githubAAAA from "../fixtures/doh/github.com.AAAA.json";
import { recordCheck, type CheckRecordInput } from "../../src/agent/checks";
import { storageDb, type Db } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import {
  applyTransition,
  bumpGeneration,
  getHostname,
  getLiveHostname,
  listChecks,
  listEvents,
  putSettings
} from "../../src/agent/repo";
import type { HostnameRow } from "../../src/agent/rows";
import type { DnsEvidence } from "../../src/core/routes";
import type { CollectResult } from "../../src/dns/evidence";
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

/** Settings plus one imported hostname; returns its row. */
function setup(
  db: Db,
  hostname = "shop.customer-one.com",
  customer_status = "churned",
  settings = true
): HostnameRow {
  if (settings) putSettings(db, SETTINGS, null, T0);
  const r = importHostnames(db, [{ hostname, customer_status }], "user", T0);
  if (!r.ok || !r.results[0].ok) throw new Error("setup import failed");
  return getLiveHostname(db, hostname)!;
}

const evidence = (
  dns: DnsEvidence,
  nameservers = ["ns1.registrar-dns.net"]
): CollectResult => ({
  kind: "evidence",
  dns,
  ns: { domain: "customer-one.com", nameservers },
  lookups: []
});
const NX = evidence({ kind: "nxdomain" }, []);
const TO_TARGET = evidence({
  kind: "resolved",
  cnameChain: [TARGET],
  addresses: ["104.16.5.5"]
});
const DNS_ERROR: CollectResult = {
  kind: "dns_error",
  reason: "servfail",
  detail: "A: SERVFAIL",
  comments: [],
  lookups: []
};

const input = (
  row: HostnameRow,
  collected: CollectResult,
  generation = row.generation
): CheckRecordInput => ({
  hostnameId: row.id,
  generation,
  sweepId: null,
  startedAt: T0 + 10,
  finishedAt: T0 + 20,
  collected
});

const findingCodes = (db: Db, id: number) =>
  JSON.parse(listChecks(db, id)[0].findingsJson).map(
    (f: { code: string }) => f.code
  );

describe("recordCheck: one transaction", () => {
  it("stores the check, sets the check fields and applies the transition with its event", async () => {
    await inAgent("rec-evidence", (_a, db) => {
      const row = setup(db);
      const r = recordCheck(db, input(row, NX), T0 + 30);
      expect(r).toMatchObject({
        status: "recorded",
        outcome: "evidence",
        state: "abandoned",
        changed: true
      });

      const [check] = listChecks(db, row.id);
      expect(check).toMatchObject({
        generation: 0,
        outcome: "evidence",
        class: "abandoned",
        routesToUs: "no",
        rule: "nxdomain"
      });
      expect(getHostname(db, row.id)).toMatchObject({
        state: "abandoned",
        routesToUs: "no",
        notRoutingSince: T0 + 30,
        consecutiveDnsErrors: 0,
        lastCheckedAt: T0 + 30,
        version: 2
      });
      expect(listEvents(db, row.id)[1]).toMatchObject({
        toState: "abandoned",
        actor: "system",
        reason: "check",
        checkId: check.id
      });
      const findings = JSON.parse(check.findingsJson);
      expect(
        findings
          .filter((f: { decisive: boolean }) => f.decisive)
          .map((f: { code: string }) => f.code)
      ).toEqual(["NXDOMAIN"]);
    });
  });

  it("a duplicate for the same generation does nothing else, even with different evidence", async () => {
    await inAgent("rec-dup", (_a, db) => {
      const row = setup(db);
      recordCheck(db, input(row, NX), T0 + 30);
      const before = getHostname(db, row.id);
      expect(recordCheck(db, input(row, TO_TARGET), T0 + 40)).toEqual({
        status: "duplicate"
      });
      expect(getHostname(db, row.id)).toEqual(before);
      expect(listChecks(db, row.id)).toHaveLength(1);
      expect(listEvents(db, row.id)).toHaveLength(2);
    });
  });

  it("a stale generation writes nothing", async () => {
    await inAgent("rec-stale", (_a, db) => {
      const row = setup(db);
      expect(recordCheck(db, input(row, NX, 5), T0 + 30)).toEqual({
        status: "stale"
      });
      expect(listChecks(db, row.id)).toEqual([]);
      expect(getHostname(db, row.id)).toEqual(row);
    });
  });

  // The workflow only collects evidence; classification uses the row as
  // stored when the check is recorded.
  it("classifies with the customer status at record time, not at collect time", async () => {
    await inAgent("rec-current", (_a, db) => {
      const row = setup(db, "shop.customer-one.com", "churned");
      // Changed between collect and record, without a generation bump.
      db.exec(
        "UPDATE hostnames SET customer_status = 'active' WHERE id = ?",
        row.id
      );
      expect(recordCheck(db, input(row, NX), T0 + 30)).toMatchObject({
        status: "recorded",
        state: "drifted"
      });
      expect(listChecks(db, row.id)[0].class).toBe("drifted");
    });
  });

  it("rolls back everything, the check row included, when the event insert fails", async () => {
    await inAgent("rec-rollback", (_a, db) => {
      const row = setup(db);
      const failing: Db = {
        exec: (sql, ...params) => {
          if (/^\s*INSERT INTO events/i.test(sql))
            throw new Error("event insert failed");
          return db.exec(sql, ...params);
        },
        transaction: (fn) => db.transaction(fn)
      };
      expect(() => recordCheck(failing, input(row, NX), T0 + 30)).toThrow(
        /event insert failed/
      );
      expect(listChecks(db, row.id)).toEqual([]);
      expect(getHostname(db, row.id)).toEqual(row);
    });
  });

  it("without settings writes nothing", async () => {
    await inAgent("rec-nosettings", (_a, db) => {
      const row = setup(db, "shop.customer-one.com", "churned", false);
      expect(recordCheck(db, input(row, NX), T0 + 30)).toEqual({
        status: "no-settings"
      });
      expect(listChecks(db, row.id)).toEqual([]);
    });
  });
});

describe("recordCheck: DNS errors", () => {
  it("counts consecutive errors, keeps the state, and adds DNS_UNRESOLVABLE on the third", async () => {
    await inAgent("rec-dnserr", (_a, db) => {
      let row = setup(db);
      recordCheck(db, input(row, NX), T0 + 1);
      row = getHostname(db, row.id)!;
      for (let i = 1; i <= 3; i++) {
        const gen = bumpGeneration(db, row.id, row.generation, T0 + i * 10)!;
        row = getHostname(db, row.id)!;
        expect(
          recordCheck(db, input(row, DNS_ERROR, gen), T0 + i * 10 + 5)
        ).toMatchObject({
          status: "recorded",
          outcome: "dns_error",
          state: "abandoned",
          changed: false,
          consecutiveDnsErrors: i
        });
      }
      expect(getHostname(db, row.id)).toMatchObject({
        state: "abandoned",
        consecutiveDnsErrors: 3,
        routesToUs: "no",
        notRoutingSince: T0 + 1
      });
      expect(findingCodes(db, row.id)).toEqual(["DNS_UNRESOLVABLE"]);
      expect(listChecks(db, row.id)[0]).toMatchObject({
        outcome: "dns_error",
        class: null,
        routesToUs: null,
        rule: null
      });
      expect(listEvents(db, row.id)).toHaveLength(2);

      const gen = bumpGeneration(db, row.id, row.generation, T0 + 100)!;
      row = getHostname(db, row.id)!;
      recordCheck(db, input(row, NX, gen), T0 + 105);
      expect(getHostname(db, row.id)!.consecutiveDnsErrors).toBe(0);
    });
  });
});

describe("recordCheck: states outside the check-recorded rule", () => {
  it("a kept row stores the evidence and stays kept", async () => {
    await inAgent("rec-kept", (_a, db) => {
      const row = setup(db);
      const kept = applyTransition(db, row.id, "kept", "user", row, {
        now: T0,
        reason: "keep",
        keptUntil: T0 + 1e9
      });
      if (!kept.ok) throw new Error("setup");
      expect(recordCheck(db, input(kept.row, NX), T0 + 30)).toMatchObject({
        status: "recorded",
        state: "kept",
        changed: false
      });
      expect(listChecks(db, row.id)).toHaveLength(1);
      expect(listEvents(db, row.id)).toHaveLength(2);
    });
  });

  it("an approved row: a releasable re-check stays approved; a non-releasable one cancels the approval", async () => {
    await inAgent("rec-approved", (_a, db) => {
      let row = setup(db);
      recordCheck(db, input(row, NX), T0 + 1);
      row = getHostname(db, row.id)!;
      const checkId = listChecks(db, row.id)[0].id;
      const approved = applyTransition(db, row.id, "approved", "user", row, {
        now: T0 + 2,
        reason: "approve",
        checkId,
        releaseAfter: T0 + 1e9
      });
      if (!approved.ok) throw new Error("setup");

      let gen = bumpGeneration(db, row.id, row.generation, T0 + 3)!;
      expect(
        recordCheck(db, input(approved.row, NX, gen), T0 + 4)
      ).toMatchObject({ state: "approved", changed: false });

      gen = bumpGeneration(db, row.id, gen, T0 + 5)!;
      db.exec(
        "UPDATE hostnames SET customer_status = 'active' WHERE id = ?",
        row.id
      );
      expect(
        recordCheck(db, input(approved.row, NX, gen), T0 + 6)
      ).toMatchObject({ state: "drifted", changed: true });
      expect(getHostname(db, row.id)).toMatchObject({
        state: "drifted",
        approvedFrom: null,
        releaseAfter: null
      });
    });
  });

  it("NS_CHANGED compares with the previous evidence check", async () => {
    await inAgent("rec-ns", (_a, db) => {
      let row = setup(db);
      recordCheck(
        db,
        input(row, evidence({ kind: "nxdomain" }, ["ns1.a-dns.net"])),
        T0 + 1
      );
      row = getHostname(db, row.id)!;
      const gen = bumpGeneration(db, row.id, row.generation, T0 + 2)!;
      recordCheck(
        db,
        input(row, evidence({ kind: "nxdomain" }, ["ns1.b-dns.net"]), gen),
        T0 + 3
      );
      expect(findingCodes(db, row.id)).toContain("NS_CHANGED");
    });
  });
});

// Synthetic: no NS response for github.com was recorded in spike A.
const githubNS = {
  Status: 0,
  TC: false,
  Question: [{ name: "github.com", type: 2 }],
  Answer: [
    { name: "github.com", type: 2, TTL: 900, data: "dns1.p08.nsone.net." }
  ]
};

function mockDoh() {
  const bodies: Record<string, unknown> = {
    "github.com A": githubA,
    "github.com AAAA": githubAAAA,
    "github.com NS": githubNS
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input as RequestInfo, init).url);
    return Response.json(
      bodies[`${url.searchParams.get("name")} ${url.searchParams.get("type")}`]
    );
  });
}

describe("requestCheck and CheckWorkflow", () => {
  it("runs load, collect and record end to end", async () => {
    mockDoh();
    const name = "wf-full";
    const id = await inAgent(name, (_a, db) => setup(db, "github.com").id);
    await using instance = await introspectWorkflowInstance(
      env.CHECK_WORKFLOW,
      `${name}-${id}-g1`
    );

    const started = await inAgent(name, (agent) => agent.requestCheck(id));
    expect(started).toEqual({
      status: "started",
      generation: 1,
      instanceId: `${name}-${id}-g1`
    });
    await instance.waitForStatus("complete");

    await inAgent(name, (_a, db) => {
      // churned, address outside Cloudflare and apex_ips: no -> abandoned.
      expect(getHostname(db, id)).toMatchObject({
        state: "abandoned",
        generation: 1,
        routesToUs: "no"
      });
      expect(listChecks(db, id)[0]).toMatchObject({
        generation: 1,
        rule: "address-elsewhere"
      });
    });
  });

  it("a duplicate start is reported as already running", async () => {
    const name = "wf-dup";
    const id = await inAgent(name, async (agent, db) => {
      const row = setup(db, "github.com");
      await agent.runWorkflow(
        "CHECK_WORKFLOW",
        { hostnameId: row.id, generation: 1, sweepId: null },
        { id: `${name}-${row.id}-g1` }
      );
      return row.id;
    });
    expect(
      await inAgent(name, (agent) => agent.requestCheck(id))
    ).toMatchObject({ status: "already-running", generation: 1 });
  });

  it("a run for an old generation exits at load and writes nothing", async () => {
    const name = "wf-old";
    const id = await inAgent(name, (_a, db) => {
      const row = setup(db, "github.com");
      bumpGeneration(db, row.id, 0, T0);
      return row.id;
    });
    await using instance = await introspectWorkflowInstance(
      env.CHECK_WORKFLOW,
      "wf-old-late"
    );
    await inAgent(name, (agent) =>
      agent.runWorkflow(
        "CHECK_WORKFLOW",
        { hostnameId: id, generation: 0, sweepId: null },
        { id: "wf-old-late" }
      )
    );
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "skipped" });
    await inAgent(name, (_a, db) => expect(listChecks(db, id)).toEqual([]));
  });

  it("a run whose generation moved on after load is rejected at record", async () => {
    const name = "wf-late";
    const id = await inAgent(name, (_a, db) => {
      const row = setup(db, "github.com");
      bumpGeneration(db, row.id, 0, T0);
      return row.id;
    });
    await using instance = await introspectWorkflowInstance(
      env.CHECK_WORKFLOW,
      "wf-late-run"
    );
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "load" }, { hostname: "github.com" });
      await m.mockStepResult(
        { name: "collect" },
        { startedAt: T0, finishedAt: T0 + 1, collected: NX }
      );
    });
    await inAgent(name, (agent) =>
      agent.runWorkflow(
        "CHECK_WORKFLOW",
        { hostnameId: id, generation: 0, sweepId: null },
        { id: "wf-late-run" }
      )
    );
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "stale" });
    await inAgent(name, (_a, db) => expect(listChecks(db, id)).toEqual([]));
  });

  it.each([
    ["releasing", "not-checkable"],
    ["released", "not-checkable"]
  ])("refuses a %s row", async (state, status) => {
    const name = `wf-refuse-${state}`;
    const id = await inAgent(name, (_a, db) => {
      const row = setup(db, "github.com");
      db.exec("UPDATE hostnames SET state = ? WHERE id = ?", state, row.id);
      return row.id;
    });
    expect(await inAgent(name, (agent) => agent.requestCheck(id))).toEqual({
      status
    });
  });

  it("refuses without settings, and for an unknown id", async () => {
    const name = "wf-refuse-other";
    const id = await inAgent(
      name,
      (_a, db) => setup(db, "github.com", "churned", false).id
    );
    expect(await inAgent(name, (agent) => agent.requestCheck(id))).toEqual({
      status: "no-settings"
    });
    expect(await inAgent(name, (agent) => agent.requestCheck(9999))).toEqual({
      status: "not-found"
    });
  });

  it("a DNS error schedules a retry after 1 minute", async () => {
    const name = "wf-retry";
    await inAgent(name, async (agent, db) => {
      const row = setup(db);
      const r = await agent.recordCheck(input(row, DNS_ERROR));
      expect(r).toMatchObject({ status: "recorded", consecutiveDnsErrors: 1 });
      const schedules = agent
        .getSchedules()
        .filter((s) => s.callback === "retryCheck");
      expect(schedules).toHaveLength(1);
      expect(schedules[0].payload).toEqual({
        hostnameId: row.id,
        generation: 0
      });
    });
  });
});

describe("reconcile: stuck checks", () => {
  it("requests a new generation for a check requested over 5 minutes ago with no check row", async () => {
    mockDoh();
    const name = "rc-stuck";
    await using workflows = await introspectWorkflow(env.CHECK_WORKFLOW);
    const id = await inAgent(name, (_a, db) => {
      const row = setup(db, "github.com");
      bumpGeneration(db, row.id, 0, Date.now() - 6 * 60_000);
      return row.id;
    });
    const r = await inAgent(name, (agent) => agent.reconcileStuckChecks());
    expect(r).toEqual([{ id, generation: 1, status: "started" }]);
    expect(await workflows.get()).toHaveLength(1);
    await inAgent(name, (_a, db) =>
      expect(getHostname(db, id)!.generation).toBe(2)
    );
  });

  it("leaves a recent request alone", async () => {
    const name = "rc-recent";
    await inAgent(name, async (agent, db) => {
      const row = setup(db, "github.com");
      bumpGeneration(db, row.id, 0, Date.now());
      expect(await agent.reconcileStuckChecks()).toEqual([]);
    });
  });
});
