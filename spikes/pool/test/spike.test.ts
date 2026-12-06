// Spike: the five questions from the Milestone 2 plan, plus the DO SQLite
// and schedule() behaviour the integration tests would rely on.
/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, exports } from "cloudflare:workers";
import {
  introspectWorkflowInstance,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../tests/fixtures/doh/www.microsoft.com.A.json";
import type { SpikeAgent, SpikeEnv } from "../src/worker";

const e = env as unknown as SpikeEnv;
const agent = (name: string) => getAgentByName(e.SpikeAgent, name);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Q1: agents decorators and AIChatAgent under the plugin", () => {
  it("a @callable method answers over RPC; class name survives", async () => {
    const a = await agent("q1");
    expect(await a.ping()).toEqual({ name: "SpikeAgent", agent: "q1" });
  });

  it("the default export routes to the agent", async () => {
    const res = await exports.default.fetch("https://spike.local/ping");
    expect(await res.json()).toEqual({ name: "SpikeAgent", agent: "router" });
  });
});

describe("Q4: no AI binding", () => {
  it("env has no AI and the agent still starts", async () => {
    expect(e.AI).toBeUndefined();
    const a = await agent("q4");
    await runInDurableObject(a, (instance: SpikeAgent) => {
      // env is protected on the class; read it the way the agent would.
      expect((instance as unknown as { env: SpikeEnv }).env.AI).toBeUndefined();
    });
  });
});

describe("Q2 + Q3: workflow with outbound fetch, introspected", () => {
  it("a fetch mock in the test reaches the workflow step", async () => {
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push(url);
      return Response.json(fixture);
    });

    const a = await agent("q2");
    const hostnameId = await a.addHostname("www.example-customer.com");
    const id = `q2-${hostnameId}-g1`;
    await using instance = await introspectWorkflowInstance(
      e.CHECK_WORKFLOW,
      id
    );

    expect(await a.requestCheck(hostnameId, 1)).toEqual({ ok: true, id });
    await instance.waitForStatus("complete");

    expect(seen).toEqual([
      "https://cloudflare-dns.com/dns-query?name=www.microsoft.com&type=A"
    ]);
    const { checks } = await a.dump();
    expect(checks).toHaveLength(1);
    expect(JSON.parse(checks[0].answer_json as string)).toEqual(fixture);
  });

  it("mockStepResult replaces the collect step without any fetch", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const a = await agent("q3-mock");
    const hostnameId = await a.addHostname("www.example-customer.com");
    const id = `q3-mock-${hostnameId}-g1`;
    await using instance = await introspectWorkflowInstance(
      e.CHECK_WORKFLOW,
      id
    );
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "collect" }, { Status: 2 });
    });

    await a.requestCheck(hostnameId, 1);
    await instance.waitForStatus("complete");

    expect(spy).not.toHaveBeenCalled();
    expect(await instance.waitForStepResult({ name: "record" })).toMatchObject({
      written: 1
    });
    const { checks } = await a.dump();
    expect(checks[0].status).toBe(2);
  });

  it("a failing step retries, and the record step stays single", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(fixture)
    );
    const a = await agent("q3-retry");
    const hostnameId = await a.addHostname("www.example-customer.com");
    const id = `q3-retry-${hostnameId}-g1`;
    await using instance = await introspectWorkflowInstance(
      e.CHECK_WORKFLOW,
      id
    );
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "collect" }, new Error("boom"), 2);
    });

    await a.requestCheck(hostnameId, 1);
    await instance.waitForStatus("complete");
    expect((await a.dump()).checks).toHaveLength(1);
  });

  it("duplicate start: message matches isAlreadyExistsError", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(fixture)
    );
    const a = await agent("q3-dup");
    const hostnameId = await a.addHostname("www.example-customer.com");
    const id = `q3-dup-${hostnameId}-g1`;
    await using instance = await introspectWorkflowInstance(
      e.CHECK_WORKFLOW,
      id
    );
    await a.requestCheck(hostnameId, 1);
    await instance.waitForStatus("complete");

    const again = await a.requestCheck(hostnameId, 1);
    expect(again.ok).toBe(false);
    expect(again).toMatchObject({
      message: expect.stringContaining("instance.already_exists")
    });
  });

  it("a repeat record for the same generation writes nothing", async () => {
    const a = await agent("q3-idem");
    const first = await a.recordCheck(7, 3, 0, {});
    const second = await a.recordCheck(7, 3, 0, {});
    console.log("rowsWritten, insert then conflict:", first, second);
    expect(first.written).toBe(1);
    expect(second.written).toBe(0);
  });

  it("compare-and-set UPDATE: RETURNING vs rowsWritten", async () => {
    const a = await agent("q3-cas");
    const id = await a.addHostname("cas.example-customer.com");
    const hit = await a.casUpdate(id, "unknown", "healthy");
    const miss = await a.casUpdate(id, "unknown", "drifted");
    console.log("rowsWritten, CAS hit then miss:", hit, miss);
    expect(hit.returned).toBe(1);
    expect(miss.returned).toBe(0);
  });
});

describe("DO SQLite and schedule()", () => {
  it("partial unique index; transactionSync rolls back on throw", async () => {
    const a = await agent("sql");
    await a.addHostname("dup.example-customer.com");
    const r = await a.insertTwiceInTransaction("dup.example-customer.com");
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/UNIQUE/);
    expect((await a.dump()).log).toEqual([]); // the first insert rolled back
  });

  it("a released row frees the hostname for a new live row", async () => {
    const a = await agent("sql-released");
    await runInDurableObject(a, (_i: SpikeAgent, state) => {
      state.storage.sql.exec(
        "INSERT INTO hostnames (hostname, state) VALUES ('x.example-customer.com', 'released')"
      );
    });
    await expect(a.addHostname("x.example-customer.com")).resolves.toBeTypeOf(
      "number"
    );
  });

  it("schedule() fires through runDurableObjectAlarm", async () => {
    const a = await agent("sched");
    await a.scheduleSoon();
    // The alarm is set an hour out; move JS time past it, then run it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
    try {
      expect(await runDurableObjectAlarm(a)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect((await a.dump()).log).toEqual([{ what: "fired:reconcile" }]);
  });
});
