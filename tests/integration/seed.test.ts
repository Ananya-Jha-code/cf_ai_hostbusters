// Milestone 2 end to end (DESIGN §19): the demo seed swept through the real
// Worker and REST API, with no AI binding. DoH answers come from the
// synthetic fixture tests/fixtures/doh/seed.json. Every class appears,
// each decided by the expected rule, and a second sweep writes no
// state-change events.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import seed from "../fixtures/doh/seed.json";
import { storageDb } from "../../src/agent/db";
import {
  DEMO_APEX_IP,
  DEMO_HOSTNAMES,
  DEMO_SAAS_TARGET,
  seedDemo
} from "../../src/seed/demo";
import type { SweepAgent } from "../../src/server";

const BASE = "https://hostbusters.example-host.dev";

/** Expected outcome per seed hostname: class (null for a DNS error) and deciding rule. */
const EXPECTED: Record<string, { state: string; rule: string | null }> = {
  "shop.alder-demo.com": { state: "healthy", rule: "cname-target" },
  "birch-demo.com": { state: "healthy", rule: "apex-ip" },
  "www.cedar-demo.com": { state: "healthy", rule: "cannot-tell" },
  "shop.dogwood-demo.com": { state: "drifted", rule: "cname-elsewhere" },
  "www.elm-demo.com": { state: "drifted", rule: "nxdomain" },
  "shop.fir-demo.com": { state: "captive", rule: "cname-target" },
  "ginkgo-demo.com": { state: "captive", rule: "apex-ip" },
  "www.hazel-demo.com": { state: "abandoned", rule: "address-elsewhere" },
  "www.juniper-demo.com": { state: "abandoned", rule: "cannot-tell" },
  "shop.larch-demo.com": { state: "abandoned", rule: "cname-elsewhere" },
  "old.maple-demo.com": { state: "suspect", rule: "nxdomain" },
  "new.oak-demo.com": { state: "watching", rule: "no-records" },
  "www.pine-demo.com": { state: "healthy", rule: "cname-target" },
  "www.spruce-demo.com": { state: "unknown", rule: null }
};

afterEach(() => {
  vi.restoreAllMocks();
});

function mockSeedDoh() {
  const responses = (seed as { responses: Record<string, unknown> }).responses;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input as RequestInfo, init).url);
    const key = `${url.searchParams.get("name")} ${url.searchParams.get("type")}`;
    const body = responses[key];
    if (body === undefined) throw new Error(`no seed fixture for ${key}`);
    return Response.json(body);
  });
}

class Client {
  cookie: string | null = null;
  async call(method: string, path: string, body?: unknown, ifMatch?: string) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== "GET") headers.origin = BASE;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (ifMatch) headers["if-match"] = ifMatch;
    const res = await exports.default.fetch(`${BASE}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0];
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
}

async function sweepToTheEnd(c: Client) {
  const start = await c.call("POST", "/sweeps");
  expect(start.status).toBe(202);
  let sweep: { body: Record<string, unknown> } = { body: {} };
  await vi.waitFor(
    async () => {
      sweep = await c.call("GET", `/sweeps/${start.body.sweep_id}`);
      expect(sweep.body.finished_at).not.toBeNull();
    },
    { timeout: 30_000, interval: 100 }
  );
  return sweep.body;
}

describe("Milestone 2 end to end: the demo seed", () => {
  // Two full sweeps through the real Worker take longer than Vitest's
  // default 5 s when the whole suite runs, so the same 30 s as the waits.
  it("sweeps every class with no AI, and a second sweep writes no events", async () => {
    expect((env as { AI?: unknown }).AI).toBeUndefined();
    mockSeedDoh();

    const c = new Client();
    const session = await c.call("GET", "/session");
    const put = await c.call(
      "PUT",
      "/settings",
      {
        saas_target: DEMO_SAAS_TARGET,
        apex_ips: [DEMO_APEX_IP],
        grace_days_abandoned: 7,
        grace_days_captive: 1,
        demo_mode: true,
        inventory_source: "manual"
      },
      '"settings.0"'
    );
    expect(put.status).toBe(200);

    const stub = await getAgentByName(env.SweepAgent, session.body.visitor_id);
    await runInDurableObject(stub, (_a: SweepAgent, state) =>
      seedDemo(storageDb(state.storage), Date.now())
    );

    const first = await sweepToTheEnd(c);
    expect(first).toMatchObject({
      total: 14,
      checked: 14,
      in_flight: 0,
      pending: 0
    });
    expect(first.by_class).toEqual({
      healthy: 4,
      watching: 1,
      drifted: 2,
      suspect: 1,
      abandoned: 3,
      captive: 2,
      dns_error: 1,
      skipped: 0
    });

    const list = await c.call("GET", "/hostnames?limit=100");
    expect(list.body.items).toHaveLength(DEMO_HOSTNAMES.length);
    const eventsAfterFirst: Record<string, number> = {};
    for (const row of list.body.items as {
      id: number;
      hostname: string;
      state: string;
    }[]) {
      const want = EXPECTED[row.hostname];
      expect(row.state, row.hostname).toBe(want.state);
      const detail = await c.call("GET", `/hostnames/${row.id}`);
      expect(detail.body.latest_check.rule, row.hostname).toBe(want.rule);
      const decisive = (
        detail.body.latest_check.findings as {
          code: string;
          decisive: boolean;
        }[]
      ).filter((f) => f.decisive);
      expect(decisive.length, row.hostname).toBe(want.rule === null ? 0 : 1);
      eventsAfterFirst[row.hostname] = (
        await c.call("GET", `/hostnames/${row.id}/events`)
      ).body.items.length;
    }

    // The DNS error kept the row's state and counted.
    const spruce = list.body.items.find(
      (h: { hostname: string }) => h.hostname === "www.spruce-demo.com"
    );
    expect(spruce).toMatchObject({
      state: "unknown",
      consecutive_dns_errors: 1
    });
    // The suspect row kept its seeded start, ten days ago.
    const maple = list.body.items.find(
      (h: { hostname: string }) => h.hostname === "old.maple-demo.com"
    );
    expect(Date.now() - maple.not_routing_since).toBeGreaterThan(
      9 * 24 * 60 * 60 * 1000
    );

    const second = await sweepToTheEnd(c);
    expect(second.by_class).toEqual(first.by_class);
    const again = await c.call("GET", "/hostnames?limit=100");
    for (const row of again.body.items as {
      id: number;
      hostname: string;
      state: string;
    }[]) {
      expect(row.state, row.hostname).toBe(EXPECTED[row.hostname].state);
      const events = (await c.call("GET", `/hostnames/${row.id}/events`)).body
        .items.length;
      expect(events, `${row.hostname}: no new state-change events`).toBe(
        eventsAfterFirst[row.hostname]
      );
    }
  }, 30_000);
});
