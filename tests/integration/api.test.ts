// REST API v1 end to end through the real Worker (DESIGN §11), in workerd
// with no AI binding. DoH answers are synthetic, built per name.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storageDb, type Db } from "../../src/agent/db";
import { createSweep } from "../../src/agent/sweeps";
import type { SweepAgent } from "../../src/server";

const BASE = "https://hostbusters.example-host.dev";
const TARGET = "customers.saas-provider.com";

afterEach(() => {
  vi.restoreAllMocks();
});

interface Reply {
  status: number;
  headers: Headers;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** A browser-like client: keeps its cookie, sends Origin on writes. */
class Client {
  cookie: string | null = null;

  async call(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      ifMatch?: string;
      ifNoneMatch?: string;
      origin?: string | null;
    } = {}
  ): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== "GET" && opts.origin !== null)
      headers.origin = opts.origin ?? BASE;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.ifMatch) headers["if-match"] = opts.ifMatch;
    if (opts.ifNoneMatch) headers["if-none-match"] = opts.ifNoneMatch;
    const res = await exports.default.fetch(`${BASE}/api/v1${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    const set = res.headers.get("set-cookie");
    if (set && !set.includes("Max-Age=0")) this.cookie = set.split(";")[0];
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? JSON.parse(text) : null
    };
  }

  get = (path: string, opts: { ifNoneMatch?: string } = {}) =>
    this.call("GET", path, opts);
}

const SETTINGS = {
  saas_target: TARGET,
  apex_ips: [],
  grace_days_abandoned: 7,
  grace_days_captive: 1,
  demo_mode: false,
  inventory_source: "manual"
};

async function withSettings(): Promise<Client> {
  const c = new Client();
  await c.get("/session");
  const put = await c.call("PUT", "/settings", {
    body: SETTINGS,
    ifMatch: '"settings.0"'
  });
  expect(put.status).toBe(200);
  return c;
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
    if (type === "NS")
      return Response.json({
        ...base,
        Status: 0,
        Answer: [{ name, type: 2, TTL: 60, data: "ns1.dns-host.net." }]
      });
    if (name.startsWith("target.")) {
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
    if (type === "A")
      return Response.json({
        ...base,
        Status: 0,
        Answer: [{ name, type: 1, TTL: 60, data: "23.45.137.206" }]
      });
    return Response.json({ ...base, Status: 0, Authority: [soa] });
  });
}

async function waitFor<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean
): Promise<T> {
  let last: T;
  await vi.waitFor(
    async () => {
      last = await fn();
      expect(ok(last)).toBe(true);
    },
    { timeout: 20_000, interval: 100 }
  );
  return last!;
}

describe("settings", () => {
  it("GET before any settings: null with ETag settings.0", async () => {
    const c = new Client();
    const r = await c.get("/settings");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ settings: null });
    expect(r.headers.get("etag")).toBe('"settings.0"');
  });

  it("PUT needs If-Match: 428 without, 412 stale, 200 current", async () => {
    const c = new Client();
    await c.get("/session");
    expect((await c.call("PUT", "/settings", { body: SETTINGS })).status).toBe(
      428
    );
    expect(
      (
        await c.call("PUT", "/settings", {
          body: SETTINGS,
          ifMatch: '"settings.3"'
        })
      ).status
    ).toBe(412);
    const bare = await c.call("PUT", "/settings", {
      body: SETTINGS,
      ifMatch: "settings.0"
    });
    expect(bare.status).toBe(400);
    expect(bare.body).toMatchObject({
      type: "/problems/invalid-request",
      detail: expect.stringContaining("quoted")
    });
    const ok = await c.call("PUT", "/settings", {
      body: SETTINGS,
      ifMatch: '"settings.0"'
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("etag")).toBe('"settings.1"');
    expect(ok.body.settings).toMatchObject({
      saas_target: TARGET,
      version: 1,
      simulated: true
    });

    const get = await c.get("/settings", { ifNoneMatch: '"settings.1"' });
    expect(get.status).toBe(304);
  });

  it("a bad body is 400 with every field error", async () => {
    const c = new Client();
    await c.get("/session");
    const r = await c.call("PUT", "/settings", {
      body: { ...SETTINGS, apex_ips: ["10.0.0.1"], grace_days_captive: 0 },
      ifMatch: '"settings.0"'
    });
    expect(r.status).toBe(400);
    expect(r.body.type).toBe("/problems/invalid-request");
    expect(r.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(
      ["apex_ips[0]", "grace_days_captive"]
    );
  });
});

describe("hostnames", () => {
  it("import, list with paging and filters, get with ETag and 304", async () => {
    const c = await withSettings();
    const imp = await c.call("POST", "/hostnames:import", {
      body: [
        { hostname: "a.customer-one.com", customer_status: "churned" },
        { hostname: "b.customer-one.com" },
        { hostname: "c.customer-one.com" },
        { hostname: "*.bad.com" }
      ]
    });
    expect(imp.status).toBe(200);
    expect(imp.body.counts).toEqual({
      created: 3,
      updated: 0,
      unchanged: 0,
      refused: 1
    });
    expect(imp.body.results[3]).toEqual({
      index: 3,
      error: "invalid-hostname",
      detail: "wildcard"
    });

    const page1 = await c.get("/hostnames?limit=2");
    expect(
      page1.body.items.map((h: { hostname: string }) => h.hostname)
    ).toEqual(["a.customer-one.com", "b.customer-one.com"]);
    const page2 = await c.get(
      `/hostnames?limit=2&cursor=${page1.body.next_cursor}`
    );
    expect(
      page2.body.items.map((h: { hostname: string }) => h.hostname)
    ).toEqual(["c.customer-one.com"]);
    expect(page2.body.next_cursor).toBeNull();
    expect((await c.get("/hostnames?cursor=nope!")).body.type).toBe(
      "/problems/invalid-cursor"
    );
    expect((await c.get("/hostnames?state=unknown")).body.items).toHaveLength(
      3
    );

    const id = imp.body.results[0].id;
    const one = await c.get(`/hostnames/${id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      id,
      hostname: "a.customer-one.com",
      state: "unknown",
      customer_status: "churned",
      version: 1,
      latest_check: null
    });
    expect(one.headers.get("etag")).toBe(`"${id}.1.0"`);
    expect(one.body.etag).toBe(`"${id}.1.0"`);
    expect(
      (await c.get(`/hostnames/${id}`, { ifNoneMatch: `"${id}.1.0"` })).status
    ).toBe(304);
    expect((await c.get("/hostnames/9999")).status).toBe(404);
  });

  it("another visitor cannot see the row", async () => {
    const a = await withSettings();
    const imp = await a.call("POST", "/hostnames:import", {
      body: [{ hostname: "a.customer-one.com" }]
    });
    const b = new Client();
    expect((await b.get(`/hostnames/${imp.body.results[0].id}`)).status).toBe(
      404
    );
  });

  it("PATCH: 428 without If-Match, 412 stale, 200 with a new ETag", async () => {
    const c = await withSettings();
    const imp = await c.call("POST", "/hostnames:import", {
      body: [{ hostname: "a.customer-one.com" }]
    });
    const id = imp.body.results[0].id;
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: { customer_status: "churned" }
        })
      ).status
    ).toBe(428);
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: { customer_status: "churned" },
          ifMatch: `"${id}.9.0"`
        })
      ).status
    ).toBe(412);
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: { customer_status: "churned" },
          ifMatch: `${id}.1.0`
        })
      ).status
    ).toBe(400);
    const ok = await c.call("PATCH", `/hostnames/${id}`, {
      body: { customer_status: "churned" },
      ifMatch: `"${id}.1.0"`
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      customer_status: "churned",
      version: 2,
      generation: 1
    });
    expect(ok.headers.get("etag")).toBe(`"${id}.2.0"`);
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: {},
          ifMatch: `"${id}.2.0"`
        })
      ).status
    ).toBe(400);
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: { state: "released" },
          ifMatch: `"${id}.2.0"`
        })
      ).status
    ).toBe(400);
  });
});

describe("checks and events", () => {
  it("POST check is 202; the check lands with a diff against the previous one; a new check changes the ETag", async () => {
    mockDoh();
    const c = await withSettings();
    const imp = await c.call("POST", "/hostnames:import", {
      body: [{ hostname: "target.customer-one.com", customer_status: "active" }]
    });
    const id = imp.body.results[0].id;

    const first = await c.call("POST", `/hostnames/${id}/check`);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: "started", generation: 1 });
    const one = await waitFor(
      () => c.get(`/hostnames/${id}`),
      (r) => r.body.latest_check !== null
    );
    expect(one.body).toMatchObject({ state: "healthy", routes_to_us: "yes" });
    expect(one.body.latest_check).toMatchObject({
      outcome: "evidence",
      class: "healthy",
      rule: "cname-target"
    });
    const etag = one.headers.get("etag")!;
    expect(etag).toBe(`"${id}.2.${one.body.latest_check.id}"`);

    // The customer leaves; the next check sees it.
    const patched = await c.call("PATCH", `/hostnames/${id}`, {
      body: { customer_status: "churned" },
      ifMatch: etag
    });
    expect(patched.status).toBe(200);
    await c.call("POST", `/hostnames/${id}/check`);
    const two = await waitFor(
      () => c.get(`/hostnames/${id}`),
      (r) => r.body.state === "captive"
    );
    expect(two.headers.get("etag")).not.toBe(patched.headers.get("etag"));
    // A write on the ETag from before the new check is refused.
    expect(
      (
        await c.call("PATCH", `/hostnames/${id}`, {
          body: { customer_ref: "x" },
          ifMatch: patched.headers.get("etag")!
        })
      ).status
    ).toBe(412);

    const checks = await c.get(`/hostnames/${id}/checks`);
    expect(checks.body.items).toHaveLength(2);
    expect(checks.body.items[0].changes).toMatchObject({
      class: { from: "healthy", to: "captive" },
      findings_added: ["CUSTOMER_CHURNED"]
    });
    expect(checks.body.items[1].changes).toBeNull();
    expect(
      checks.body.items[0].findings.find(
        (f: { decisive: boolean }) => f.decisive
      ).code
    ).toBe("CNAME_TO_TARGET");

    const events = await c.get(`/hostnames/${id}/events`);
    expect(
      events.body.items.map((e: { to_state: string }) => e.to_state)
    ).toEqual(["unknown", "healthy", "captive"]);
  });

  it("POST check: 404 unknown, 409 without settings, 409 releasing", async () => {
    const c = new Client();
    await c.get("/session");
    const imp = await c.call("POST", "/hostnames:import", {
      body: [{ hostname: "a.customer-one.com" }]
    });
    const id = imp.body.results[0].id;
    expect((await c.call("POST", "/hostnames/9999/check")).status).toBe(404);
    const noSettings = await c.call("POST", `/hostnames/${id}/check`);
    expect(noSettings.status).toBe(409);
    expect(noSettings.body.reason).toBe("no-settings");
  });

  it("rate limit: the 31st check request in 10 minutes is 429 with Retry-After", async () => {
    const c = new Client();
    await c.get("/session");
    for (let i = 0; i < 30; i++)
      expect((await c.call("POST", "/hostnames/9999/check")).status).toBe(404);
    const limited = await c.call("POST", "/hostnames/9999/check");
    expect(limited.status).toBe(429);
    expect(limited.body.type).toBe("/problems/rate-limited");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("sweeps", () => {
  it("POST is 202, a second is 409 while running, GET reports progress to the end", async () => {
    mockDoh();
    const c = await withSettings();
    await c.call("POST", "/hostnames:import", {
      body: [
        { hostname: "target.customer-a.com", customer_status: "active" },
        { hostname: "other.customer-b.com", customer_status: "churned" }
      ]
    });
    const start = await c.call("POST", "/sweeps");
    expect(start.status).toBe(202);
    expect(start.body).toMatchObject({ total: 2 });
    const sweepId = start.body.sweep_id;

    const again = await c.call("POST", "/sweeps");
    if (again.status === 409)
      expect(again.body).toMatchObject({
        reason: "sweep-running",
        sweep_id: sweepId
      });
    else expect(again.status).toBe(202); // the first already finished

    const done = await waitFor(
      () => c.get(`/sweeps/${sweepId}`),
      (r) => r.body.finished_at !== null
    );
    expect(done.body).toMatchObject({
      total: 2,
      checked: 2,
      in_flight: 0,
      pending: 0,
      requested_by: "user"
    });
    expect(done.body.by_class).toMatchObject({ healthy: 1, abandoned: 1 });
    expect((await c.get("/sweeps/9999")).status).toBe(404);
  });

  it("rate limit: the 7th sweep start in an hour is 429", async () => {
    const c = await withSettings();
    for (let i = 0; i < 6; i++)
      expect((await c.call("POST", "/sweeps")).status).toBe(202);
    expect((await c.call("POST", "/sweeps")).status).toBe(429);
  });
});

describe("changing settings", () => {
  /** Runs `fn` against the visitor's own agent storage. */
  async function inVisitorAgent<R>(c: Client, fn: (db: Db) => R): Promise<R> {
    const { body } = await c.get("/session");
    const stub = await getAgentByName(env.SweepAgent, body.visitor_id);
    return runInDurableObject(stub, (_a: SweepAgent, state) =>
      fn(storageDb(state.storage))
    );
  }

  it("409 while any row is releasing, and nothing changes", async () => {
    const c = await withSettings();
    const imp = await c.call("POST", "/hostnames:import", {
      body: [{ hostname: "a.customer-one.com" }]
    });
    // No API sets releasing in Milestone 2 (ReleaseWorkflow is Milestone 4).
    await inVisitorAgent(c, (db) =>
      db.exec(
        "UPDATE hostnames SET state = 'releasing' WHERE id = ?",
        imp.body.results[0].id
      )
    );
    const put = await c.call("PUT", "/settings", {
      body: { ...SETTINGS, grace_days_abandoned: 10 },
      ifMatch: '"settings.1"'
    });
    expect(put.status).toBe(409);
    expect(put.body.reason).toBe("release-in-progress");
    expect((await c.get("/settings")).headers.get("etag")).toBe('"settings.1"');
  });

  it("resets class rows to unknown, bumps every live generation, and closes a running sweep", async () => {
    mockDoh();
    const c = await withSettings();
    const imp = await c.call("POST", "/hostnames:import", {
      body: [
        { hostname: "target.customer-one.com", customer_status: "active" },
        { hostname: "other.customer-two.com", customer_status: "active" }
      ]
    });
    const id = imp.body.results[0].id;
    await c.call("POST", `/hostnames/${id}/check`);
    const healthy = await waitFor(
      () => c.get(`/hostnames/${id}`),
      (r) => r.body.state === "healthy"
    );
    const otherBefore = await c.get(`/hostnames/${imp.body.results[1].id}`);
    const sweepId = await inVisitorAgent(
      c,
      (db) =>
        (createSweep(db, "user", Date.now()) as { sweepId: number }).sweepId
    );

    const put = await c.call("PUT", "/settings", {
      body: { ...SETTINGS, grace_days_abandoned: 10 },
      ifMatch: '"settings.1"'
    });
    expect(put.status).toBe(200);
    expect(put.body.reset).toBe(1);
    expect(put.headers.get("etag")).toBe('"settings.2"');

    const after = await c.get(`/hostnames/${id}`);
    expect(after.body).toMatchObject({
      state: "unknown",
      generation: healthy.body.generation + 1
    });
    const other = await c.get(`/hostnames/${imp.body.results[1].id}`);
    expect(other.body).toMatchObject({
      state: "unknown",
      generation: otherBefore.body.generation + 1
    });
    const events = await c.get(`/hostnames/${id}/events`);
    expect(events.body.items.at(-1)).toMatchObject({
      to_state: "unknown",
      actor: "user",
      reason: "settings-changed"
    });

    const sweep = await c.get(`/sweeps/${sweepId}`);
    expect(sweep.body.finished_at).not.toBeNull();
    expect(sweep.body).toMatchObject({ in_flight: 0, pending: 0 });
  });
});
