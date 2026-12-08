// ReleaseWorkflow (DESIGN §14) end to end on real Durable Object SQLite
// and local Workflows, with the manual inventory adapter. The release-path
// fixtures from §19: the customer becomes active during grace, the adapter
// fails mid-release, a duplicate release, and the cap on failed attempts.
// No AI binding; DoH answers are synthetic (NXDOMAIN), and every request
// is recorded so the final check can be shown to bypass caches.
import { env } from "cloudflare:workers";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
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
import type { Inventory } from "../../src/inventory/types";
import type { StartReleaseResult, SweepAgent } from "../../src/server";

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
const HOST = "gone.customer-a.com";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every DoH question answers NXDOMAIN; each request's init is kept. */
function mockDoh(): RequestInit[] {
  const inits: RequestInit[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    inits.push(init ?? {});
    const url = new URL(
      input instanceof Request ? input.url : String(input as string | URL)
    );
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
  return inits;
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
function classed(db: Db, status: CustomerStatus = "churned"): number {
  putSettings(db, SETTINGS, null, Date.now());
  const r = importHostnames(
    db,
    [{ hostname: HOST, customer_status: status }],
    "user",
    Date.now()
  );
  if (!r.ok || !r.results[0].ok) throw new Error("setup import failed");
  const row = getLiveHostname(db, HOST)!;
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
        dns: NXDOMAIN,
        ns: { domain: HOST, nameservers: [] },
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

function events(db: Db, id: number) {
  return db
    .exec(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE hostname_id = ? ORDER BY id`,
      id
    )
    .map(parseEventRow);
}

/**
 * An abandoned row, approved by the user, whose grace period has passed
 * (release_after moved back rather than waiting 7 days).
 */
async function approvedAndDue(
  name: string,
  status: CustomerStatus = "churned"
): Promise<number> {
  return inAgent(name, async (agent, db) => {
    const id = classed(db, status);
    const r = await api(agent, {
      route: "hostnames.approve",
      id,
      ifMatch: await etagOf(agent, id)
    });
    expect(r).toMatchObject({ kind: "json", body: { state: "approved" } });
    db.exec(
      "UPDATE hostnames SET release_after = ? WHERE id = ?",
      Date.now() - 1000,
      id
    );
    return id;
  });
}

async function waitFor(instanceId: string) {
  let output: unknown = null;
  await vi.waitFor(
    async () => {
      const s = await (await env.RELEASE_WORKFLOW.get(instanceId)).status();
      expect(["complete", "errored"]).toContain(s.status);
      output = s.output;
    },
    { timeout: 20_000, interval: 50 }
  );
  return output as { status: string };
}

/** Starts one attempt and waits for it to finish. */
async function runAttempt(name: string, id: number) {
  const started = await inAgent(name, (agent) => agent.startRelease(id));
  expect(started).toMatchObject({ status: "started" });
  const s = started as Extract<StartReleaseResult, { instanceId: string }>;
  return { ...s, output: await waitFor(s.instanceId) };
}

/** The manual adapter with its calls counted, and failures injected. */
function adapter(
  agent: SweepAgent,
  fail: { release?: boolean; confirm?: boolean } = {}
) {
  // The class's own adapter, not an earlier test override.
  const real = (
    Object.getPrototypeOf(agent) as { inventory(this: SweepAgent): Inventory }
  ).inventory.call(agent);
  const calls = { release: 0, confirm: 0 };
  const inv: Inventory = {
    simulated: true,
    list: (c, l) => real.list(c, l),
    async release(item, gen) {
      calls.release++;
      if (fail.release) throw new Error("adapter down");
      return real.release(item, gen);
    },
    async confirmGone(item) {
      calls.confirm++;
      if (fail.confirm) return false;
      return real.confirmGone(item);
    }
  };
  agent.inventory = () => inv;
  return calls;
}

describe("the release path", () => {
  it("approve schedules the grace timer; a due release is re-checked, released and verified", async () => {
    const inits = mockDoh();
    const name = "rel-ok";
    const id = await inAgent(name, async (agent, db) => {
      const id = classed(db);
      const r = await api(agent, {
        route: "hostnames.approve",
        id,
        ifMatch: await etagOf(agent, id)
      });
      const releaseAfter = (r as { body: { release_after: number } }).body
        .release_after;
      const timers = agent
        .getSchedules()
        .filter((s) => s.callback === "releaseDue");
      expect(timers.map((t) => t.payload)).toEqual([
        { hostnameId: id, releaseAfter }
      ]);
      db.exec(
        "UPDATE hostnames SET release_after = ? WHERE id = ?",
        Date.now() - 1000,
        id
      );
      return id;
    });
    const calls = await inAgent(name, (agent) => adapter(agent));
    const before = inits.length;

    const { output, generation } = await runAttempt(name, id);
    expect(output).toEqual({ status: "released" });

    await inAgent(name, (_a, db) => {
      const row = getHostname(db, id)!;
      expect(row).toMatchObject({
        state: "released",
        approvedFrom: null,
        releaseAfter: null,
        releaseFailures: 0
      });
      expect(row.inventoryRemovedAt).not.toBeNull();
      // The final check, at the generation prepare moved to.
      const final = listChecks(db, id)[0];
      expect(final.generation).toBe(generation + 1);
      expect(events(db, id).slice(-2)).toMatchObject([
        {
          fromState: "approved",
          toState: "releasing",
          actor: "system",
          reason: "final-check-passed",
          checkId: final.id
        },
        {
          fromState: "releasing",
          toState: "released",
          actor: "system",
          reason: "released",
          checkId: final.id
        }
      ]);
    });
    expect(calls).toEqual({ release: 1, confirm: 1 });
    // Guarantee 4: every lookup of the final check bypassed caches.
    const finalCheck = inits.slice(before);
    expect(finalCheck.length).toBeGreaterThan(0);
    for (const init of finalCheck) {
      expect(init.cache).toBe("no-store");
      expect(new Headers(init.headers).get("cache-control")).toBe("no-cache");
    }
  });

  it("not due, not approved, or a halted sweep: no attempt starts", async () => {
    await inAgent("rel-guard", async (agent, db) => {
      const id = classed(db);
      expect(await agent.startRelease(id)).toEqual({ status: "not-approved" });
      await api(agent, {
        route: "hostnames.approve",
        id,
        ifMatch: await etagOf(agent, id)
      });
      expect(await agent.startRelease(id)).toEqual({ status: "not-due" });
      db.exec(
        "UPDATE hostnames SET release_after = ? WHERE id = ?",
        Date.now() - 1000,
        id
      );
      db.exec(
        `INSERT INTO sweeps (started_at, finished_at, requested_by, total, halted_reason, etag_seq)
         VALUES (1, 1, 'system', 0, 'circuit-breaker', 1)`
      );
      expect(await agent.startRelease(id)).toEqual({ status: "halted" });
    });
  });

  it("an approved row that comes due while a sweep is halted waits at prepare", async () => {
    const id = await approvedAndDue("rel-halt");
    await inAgent("rel-halt", (agent, db) => {
      db.exec(
        `INSERT INTO sweeps (started_at, finished_at, requested_by, total, halted_reason, etag_seq)
         VALUES (1, 1, 'system', 0, 'circuit-breaker', 1)`
      );
      const g = getHostname(db, id)!.generation;
      expect(agent.prepareRelease(id, g)).toEqual({
        status: "wait",
        generation: g + 1,
        reason: "halted"
      });
      expect(getHostname(db, id)!.state).toBe("approved");
    });
  });

  it("a regular check in flight at the old generation is discarded once prepare has run", async () => {
    const id = await approvedAndDue("rel-inflight");
    await inAgent("rel-inflight", (agent, db) => {
      // A check the user requested during grace: its run is in flight at g.
      const row = getHostname(db, id)!;
      const g = bumpGeneration(db, id, row.generation, Date.now())!;
      expect(agent.prepareRelease(id, g)).toMatchObject({
        status: "ready",
        generation: g + 1
      });
      const late = recordCheck(
        db,
        {
          hostnameId: id,
          generation: g,
          sweepId: null,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          collected: {
            kind: "evidence",
            dns: NXDOMAIN,
            ns: { domain: HOST, nameservers: [] },
            lookups: []
          }
        },
        Date.now()
      );
      expect(late).toEqual({ status: "stale" });
      expect(listChecks(db, id).some((c) => c.generation === g)).toBe(false);
    });
  });
});

describe("fixture: the customer becomes active during grace", () => {
  it("a PATCH to active cancels the approval at once; the due timer then does nothing", async () => {
    mockDoh();
    const name = "fx-active-patch";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      const calls = adapter(agent);
      const releaseAfter = getHostname(db, id)!.releaseAfter!;
      await api(agent, {
        route: "hostnames.patch",
        id,
        ifMatch: await etagOf(agent, id),
        body: { customer_status: "active" }
      });
      expect(getHostname(db, id)!.state).not.toBe("approved");
      await agent.releaseDue({ hostnameId: id, releaseAfter });
      expect(await agent.startRelease(id)).toEqual({ status: "not-approved" });
      expect(calls.release).toBe(0);
      expect(events(db, id).map((e) => e.toState)).not.toContain("releasing");
    });
  });

  it("a status that reached the row without the PATCH path: the final check cancels; the adapter is never called", async () => {
    mockDoh();
    const name = "fx-active-final";
    const id = await approvedAndDue(name);
    const calls = await inAgent(name, (agent, db) => {
      // As if written without the cancel (for example, between the
      // approval and the release); the final check must still catch it.
      db.exec(
        "UPDATE hostnames SET customer_status = 'active' WHERE id = ?",
        id
      );
      return adapter(agent);
    });
    const { output } = await runAttempt(name, id);
    expect(output).toEqual({ status: "cancelled" });
    await inAgent(name, (_a, db) => {
      const row = getHostname(db, id)!;
      // Active and not routing: drifted, never releasable (§16.3).
      expect(row).toMatchObject({
        state: "drifted",
        approvedFrom: null,
        releaseAfter: null
      });
      expect(row.inventoryRemovedAt).toBeNull();
      const final = listChecks(db, id)[0];
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "approved",
        toState: "drifted",
        actor: "system",
        reason: "final-check",
        checkId: final.id
      });
    });
    expect(calls).toEqual({ release: 0, confirm: 0 });
  });

  it("a PATCH between prepare and the final check: the final check is stale and nothing is released", async () => {
    mockDoh();
    const name = "fx-active-race";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      const calls = adapter(agent);
      const g = getHostname(db, id)!.generation;
      const prepared = agent.prepareRelease(id, g);
      expect(prepared).toMatchObject({ status: "ready" });
      await api(agent, {
        route: "hostnames.patch",
        id,
        ifMatch: await etagOf(agent, id),
        body: { customer_status: "active" }
      });
      const final = agent.recordFinalCheck({
        hostnameId: id,
        generation: g + 1,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        collected: {
          kind: "evidence",
          dns: NXDOMAIN,
          ns: { domain: HOST, nameservers: [] },
          lookups: []
        }
      });
      expect(final).toEqual({ status: "stale" });
      expect(getHostname(db, id)!.state).toBe("abandoned");
      expect(calls.release).toBe(0);
    });
  });
});

describe("fixture: the adapter fails mid-release", () => {
  it("release fails after all retries: back to approved, one failure; the next attempt releases and resets it", async () => {
    mockDoh();
    const name = "fx-adapter";
    const id = await approvedAndDue(name);
    await using wf = await introspectWorkflow(env.RELEASE_WORKFLOW);
    await wf.modifyAll(async (m) => {
      await m.disableRetryDelays();
    });
    const calls = await inAgent(name, (agent) =>
      adapter(agent, { release: true })
    );

    const first = await runAttempt(name, id);
    expect(first.output).toEqual({ status: "failed-retry" });
    // One try and 3 retries (§14).
    expect(calls.release).toBe(4);
    await inAgent(name, (_a, db) => {
      const row = getHostname(db, id)!;
      expect(row).toMatchObject({
        state: "approved",
        approvedFrom: "abandoned",
        releaseFailures: 1
      });
      expect(row.inventoryRemovedAt).toBeNull();
      expect(events(db, id).slice(-2)).toMatchObject([
        { toState: "releasing", reason: "final-check-passed" },
        {
          fromState: "releasing",
          toState: "approved",
          actor: "system",
          reason: "release-failed"
        }
      ]);
    });

    // The adapter recovers; the next attempt has a new generation.
    await inAgent(name, (agent) => adapter(agent));
    const second = await runAttempt(name, id);
    expect(second.generation).toBe(first.generation + 1);
    expect(second.output).toEqual({ status: "released" });
    await inAgent(name, (_a, db) => {
      expect(getHostname(db, id)).toMatchObject({
        state: "released",
        releaseFailures: 0
      });
    });
  });

  it("verify fails (still listed) after all retries: a failure too; the next attempt finds it already gone", async () => {
    mockDoh();
    const name = "fx-verify";
    const id = await approvedAndDue(name);
    await using wf = await introspectWorkflow(env.RELEASE_WORKFLOW);
    await wf.modifyAll(async (m) => {
      await m.disableRetryDelays();
    });
    const calls = await inAgent(name, (agent) =>
      adapter(agent, { confirm: true })
    );
    const first = await runAttempt(name, id);
    expect(first.output).toEqual({ status: "failed-retry" });
    expect(calls).toEqual({ release: 1, confirm: 4 });

    await inAgent(name, (agent) => adapter(agent));
    const second = await runAttempt(name, id);
    expect(second.output).toEqual({ status: "released" });
    await inAgent(name, (_a, db) => {
      expect(events(db, id).at(-1)).toMatchObject({
        toState: "released",
        reason: "already-gone"
      });
    });
  });
});

describe("fixture: duplicate release", () => {
  it("a second start of the same attempt is 'already running', logged and not raised", async () => {
    mockDoh();
    const name = "fx-dup-start";
    const id = await approvedAndDue(name);
    const log = vi.spyOn(console, "log");
    const [a, b] = await inAgent(name, async (agent) => [
      await agent.startRelease(id),
      await agent.startRelease(id)
    ]);
    expect(a).toMatchObject({ status: "started" });
    expect(b).toMatchObject({
      status: "already-running",
      instanceId: (a as { instanceId: string }).instanceId
    });
    expect(log).toHaveBeenCalledWith("ReleaseWorkflow already running", {
      hostnameId: id,
      generation: (a as { generation: number }).generation
    });
    await waitFor((a as { instanceId: string }).instanceId);
    await inAgent(name, (_a, db) => {
      expect(
        events(db, id).filter((e) => e.toState === "released")
      ).toHaveLength(1);
    });
  });

  it("recording the release again writes nothing", async () => {
    mockDoh();
    const name = "fx-dup-record";
    const id = await approvedAndDue(name);
    const { generation } = await runAttempt(name, id);
    await inAgent(name, (agent, db) => {
      const n = events(db, id).length;
      expect(agent.recordRelease(id, generation + 1, "released")).toEqual({
        status: "already-recorded"
      });
      expect(events(db, id)).toHaveLength(n);
    });
  });

  it("a hostname the adapter already removed counts as released (already_gone)", async () => {
    mockDoh();
    const name = "fx-dup-gone";
    const id = await approvedAndDue(name);
    await inAgent(name, (agent, db) => {
      // An earlier attempt removed it upstream, then stopped before recording.
      db.exec(
        "UPDATE hostnames SET inventory_removed_at = ? WHERE id = ?",
        Date.now(),
        id
      );
      return adapter(agent);
    });
    const { output } = await runAttempt(name, id);
    expect(output).toEqual({ status: "released" });
    await inAgent(name, (_a, db) => {
      expect(events(db, id).at(-1)).toMatchObject({
        toState: "released",
        reason: "already-gone"
      });
    });
  });

  it("two attempts racing for one row: exactly one release", async () => {
    mockDoh();
    const name = "fx-dup-race";
    const id = await approvedAndDue(name);
    const first = await inAgent(name, (agent) => agent.startRelease(id));
    // A second attempt at the generation the first has already prepared.
    const second = await inAgent(name, async (agent, db) => {
      await vi.waitFor(() =>
        expect(getHostname(db, id)!.generation).toBeGreaterThan(
          (first as { generation: number }).generation
        )
      );
      return agent.startRelease(id);
    });
    for (const s of [first, second])
      if ("instanceId" in s && s.status === "started")
        await waitFor(s.instanceId);
    await inAgent(name, (_a, db) => {
      expect(getHostname(db, id)!.state).toBe("released");
      expect(
        events(db, id).filter((e) => e.toState === "released")
      ).toHaveLength(1);
    });
  });
});

describe("fixture: the cap on failed attempts", () => {
  it("the 5th failure in a row cancels the approval back to approved_from", async () => {
    mockDoh();
    const name = "fx-cap";
    const id = await approvedAndDue(name);
    await using wf = await introspectWorkflow(env.RELEASE_WORKFLOW);
    await wf.modifyAll(async (m) => {
      await m.disableRetryDelays();
    });
    await inAgent(name, (agent) => adapter(agent, { release: true }));

    for (let attempt = 1; attempt <= 4; attempt++) {
      const { output } = await runAttempt(name, id);
      expect(output).toEqual({ status: "failed-retry" });
      await inAgent(name, (_a, db) =>
        expect(getHostname(db, id)).toMatchObject({
          state: "approved",
          releaseFailures: attempt
        })
      );
    }
    const fifth = await runAttempt(name, id);
    expect(fifth.output).toEqual({ status: "failed-cancelled" });

    await inAgent(name, async (agent, db) => {
      expect(getHostname(db, id)).toMatchObject({
        state: "abandoned",
        approvedFrom: null,
        releaseAfter: null,
        releaseFailures: 0
      });
      expect(getHostname(db, id)!.inventoryRemovedAt).toBeNull();
      expect(events(db, id).slice(-2)).toMatchObject([
        {
          fromState: "releasing",
          toState: "approved",
          reason: "release-failed"
        },
        {
          fromState: "approved",
          toState: "abandoned",
          actor: "system",
          reason: "release-failed-repeatedly"
        }
      ]);
      // A person has to approve again.
      expect(await agent.startRelease(id)).toEqual({ status: "not-approved" });
    });
  });
});

/**
 * A row taken to `releasing` the way ReleaseWorkflow does it (prepare,
 * then the final check), whose workflow then stopped: `updated_at` is
 * moved back past the 10-minute limit.
 */
function stuckReleasing(agent: SweepAgent, db: Db, id: number): number {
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
      ns: { domain: HOST, nameservers: [] },
      lookups: []
    }
  });
  if (final.status !== "releasing") throw new Error(final.status);
  db.exec(
    "UPDATE hostnames SET updated_at = ? WHERE id = ?",
    Date.now() - 11 * 60_000,
    id
  );
  return final.checkId;
}

describe("reconcile (§14): approved past due, and stuck releasing", () => {
  it("an approved row past due with no run (a lost timer) is started, and released", async () => {
    mockDoh();
    const name = "rc-due";
    const id = await approvedAndDue(name);
    const results = await inAgent(name, (agent) => agent.reconcileReleases());
    expect(results).toEqual([
      expect.objectContaining({ id, action: "start", status: "started" })
    ]);
    await waitFor((results[0] as { instanceId: string }).instanceId);
    await inAgent(name, (_a, db) =>
      expect(getHostname(db, id)!.state).toBe("released")
    );
  });

  it("reconcile keeps itself scheduled while an approved row is due", async () => {
    const name = "rc-sched";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      // A halted sweep: the row stays due, so reconcile must come back.
      db.exec(
        `INSERT INTO sweeps (started_at, finished_at, requested_by, total, halted_reason, etag_seq)
         VALUES (1, 1, 'system', 0, 'circuit-breaker', 1)`
      );
      await agent.reconcile();
      expect(getHostname(db, id)!.state).toBe("approved");
      expect(
        agent.getSchedules().filter((s) => s.callback === "reconcile")
      ).toHaveLength(1);
    });
  });

  it("a release run already in flight is 'already running', not a second release", async () => {
    mockDoh();
    const name = "rc-dup";
    const id = await approvedAndDue(name);
    const [started, reconciled] = await inAgent(name, async (agent) => [
      await agent.startRelease(id),
      await agent.reconcileReleases()
    ]);
    expect(reconciled).toEqual([
      expect.objectContaining({
        id,
        action: "start",
        status: "already-running"
      })
    ]);
    await waitFor((started as { instanceId: string }).instanceId);
    await inAgent(name, (_a, db) =>
      expect(
        events(db, id).filter((e) => e.toState === "released")
      ).toHaveLength(1)
    );
  });

  it("stuck releasing and gone upstream: released, citing the final check", async () => {
    const name = "rc-stuck-gone";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      const checkId = stuckReleasing(agent, db, id);
      // The adapter removed it, then the run stopped before recording.
      await agent.inventory().release({ hostname: HOST, ref: String(id) }, 0);
      expect(await agent.reconcileReleases()).toEqual([
        { id, action: "confirm", status: "released" }
      ]);
      expect(getHostname(db, id)!.state).toBe("released");
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "releasing",
        toState: "released",
        actor: "system",
        reason: "confirmed-gone",
        checkId
      });
    });
  });

  it("stuck releasing and still listed: back to approved, one more failure", async () => {
    const name = "rc-stuck-listed";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      stuckReleasing(agent, db, id);
      const r = await agent.reconcileReleases();
      expect(r).toEqual([{ id, action: "confirm", status: "retry" }]);
      expect(getHostname(db, id)).toMatchObject({
        state: "approved",
        releaseFailures: 1
      });
      expect(events(db, id).at(-1)).toMatchObject({
        fromState: "releasing",
        toState: "approved",
        reason: "release-failed"
      });
    });
  });

  it("stuck and still listed at the 5th failure: the approval is cancelled", async () => {
    const name = "rc-stuck-cap";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      db.exec("UPDATE hostnames SET release_failures = 4 WHERE id = ?", id);
      stuckReleasing(agent, db, id);
      expect(await agent.reconcileReleases()).toEqual([
        { id, action: "confirm", status: "cancelled" }
      ]);
      expect(getHostname(db, id)).toMatchObject({
        state: "abandoned",
        releaseFailures: 0
      });
    });
  });

  it("releasing for less than 10 minutes is left to its run", async () => {
    const name = "rc-recent";
    const id = await approvedAndDue(name);
    await inAgent(name, async (agent, db) => {
      stuckReleasing(agent, db, id);
      db.exec(
        "UPDATE hostnames SET updated_at = ? WHERE id = ?",
        Date.now() - 9 * 60_000,
        id
      );
      expect(await agent.reconcileReleases()).toEqual([]);
      expect(getHostname(db, id)!.state).toBe("releasing");
    });
  });

  it("an approved row not yet due is left to its timer", async () => {
    await inAgent("rc-notdue", async (agent, db) => {
      const id = classed(db);
      await api(agent, {
        route: "hostnames.approve",
        id,
        ifMatch: await etagOf(agent, id)
      });
      expect(await agent.reconcileReleases()).toEqual([]);
    });
  });
});
