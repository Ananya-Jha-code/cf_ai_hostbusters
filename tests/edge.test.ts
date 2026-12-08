// The request pipeline (DESIGN §9, §11, §17 "forged client"), with a fake
// agent router, fake handlers and a fake rate limiter. Order: the per-IP
// limit, route, Origin, secret, visitor, body, params, handler.
import { describe, expect, it, vi } from "vitest";
import { newVisitorId, signVisitor, VISITOR_COOKIE } from "../src/http/cookie";
import { handleEdge, type ApiHandler, type EdgeDeps } from "../src/http/edge";
import { resetLimiterWarnings, type IpRateLimiter } from "../src/http/ip-limit";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";

/** A fake Rate Limiting binding: records keys, allows while `allow` says so. */
function limiter(allow: (key: string) => boolean = () => true) {
  const keys: string[] = [];
  const binding: IpRateLimiter = {
    limit: async ({ key }) => {
      keys.push(key);
      return { success: allow(key) };
    }
  };
  return { binding, keys };
}

const ENV = { COOKIE_SECRET: SECRET, API_RATE_LIMITER: limiter().binding };
const BASE = "https://app.example-host.dev";

async function cookieFor(id = newVisitorId()) {
  return { id, header: `${VISITOR_COOKIE}=${await signVisitor(SECRET, id)}` };
}

function deps(
  handlers: EdgeDeps["handlers"] = {},
  routeAgent = vi.fn<EdgeDeps["routeAgent"]>(async () => new Response("agent"))
): EdgeDeps & { routeAgent: typeof routeAgent } {
  return { handlers, routeAgent };
}

const ok: ApiHandler = async (ctx) =>
  Response.json({
    visitor: ctx.visitorId,
    params: ctx.params,
    body: ctx.body ?? null
  });

function req(
  method: string,
  path: string,
  init: {
    cookie?: string;
    origin?: string;
    body?: string;
    type?: string;
    headers?: Record<string, string>;
  } = {}
) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.origin) headers.origin = init.origin;
  if (init.body !== undefined)
    headers["content-type"] = init.type ?? "application/json";
  return new Request(`${BASE}${path}`, { method, headers, body: init.body });
}

async function problemOf(r: Response) {
  expect(r.headers.get("content-type")).toBe("application/problem+json");
  return (await r.json()) as { type: string; status: number };
}

describe("configuration", () => {
  it("a missing or short COOKIE_SECRET is 500 everywhere, and no cookie is issued", async () => {
    const API_RATE_LIMITER = limiter().binding;
    for (const env of [
      { API_RATE_LIMITER },
      { COOKIE_SECRET: "short", API_RATE_LIMITER }
    ]) {
      for (const r of [
        req("GET", "/api/v1/session"),
        req("GET", "/agents/sweep-agent/vX")
      ]) {
        const res = await handleEdge(r, env, deps());
        expect(res.status).toBe(500);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(await problemOf(res)).toMatchObject({
          type: "/problems/server-misconfigured"
        });
      }
    }
  });
});

describe("per-IP limit on /api/* (§17)", () => {
  it("over the limit: 429 rate-limited (RFC 9457) with Retry-After, no visitor, no handler", async () => {
    const handler = vi.fn(ok);
    const { binding } = limiter(() => false);
    const res = await handleEdge(
      req("POST", "/api/v1/sweeps", {
        origin: BASE,
        headers: { "cf-connecting-ip": "198.51.100.7" }
      }),
      { COOKIE_SECRET: SECRET, API_RATE_LIMITER: binding },
      deps({ "sweeps.start": handler })
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await problemOf(res)).toMatchObject({
      type: "/problems/rate-limited",
      status: 429
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("keyed by CF-Connecting-IP; without it, one shared key", async () => {
    const { binding, keys } = limiter();
    const env = { COOKIE_SECRET: SECRET, API_RATE_LIMITER: binding };
    await handleEdge(
      req("GET", "/api/v1/session", {
        headers: { "cf-connecting-ip": " 2001:db8::1 " }
      }),
      env,
      deps()
    );
    await handleEdge(req("GET", "/api/v1/session"), env, deps());
    expect(keys).toEqual(["2001:db8::1", "unknown"]);
  });

  it("counted before routing: probing unknown paths is limited too", async () => {
    const { binding, keys } = limiter(() => false);
    const res = await handleEdge(
      req("GET", "/api/v1/nothing-here"),
      { COOKIE_SECRET: SECRET, API_RATE_LIMITER: binding },
      deps()
    );
    expect(res.status).toBe(429);
    expect(keys).toHaveLength(1);
  });

  it("a missing binding (Workers Free plan): requests are served, and a warning is logged once", async () => {
    resetLimiterWarnings();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = vi.fn(ok);
    const c = await cookieFor();
    for (let i = 0; i < 3; i++) {
      const res = await handleEdge(
        req("POST", "/api/v1/sweeps", { origin: BASE, cookie: c.header }),
        { COOKIE_SECRET: SECRET },
        deps({ "sweeps.start": handler })
      );
      expect(res.status).toBe(200);
    }
    expect(handler).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(
      /API_RATE_LIMITER is missing: per-IP limits are off/
    );
    warn.mockRestore();
  });

  it("with the binding, the same request is limited", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("POST", "/api/v1/sweeps", { origin: BASE, cookie: c.header }),
      { COOKIE_SECRET: SECRET, API_RATE_LIMITER: limiter(() => false).binding },
      deps({ "sweeps.start": ok })
    );
    expect(res.status).toBe(429);
  });

  it("/agents/* is not counted here: chat turns are limited in the agent", async () => {
    const { binding, keys } = limiter(() => false);
    const c = await cookieFor();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${c.id}`, {
        cookie: c.header,
        origin: BASE,
        headers: { upgrade: "websocket" }
      }),
      { COOKIE_SECRET: SECRET, API_RATE_LIMITER: binding },
      deps()
    );
    expect(res.status).toBe(200);
    expect(keys).toEqual([]);
  });
});

describe("visitor", () => {
  it("no cookie: a new visitor, with Set-Cookie, and the session route reports the id", async () => {
    const res = await handleEdge(req("GET", "/api/v1/session"), ENV, deps());
    expect(res.status).toBe(200);
    const set = res.headers.get("set-cookie")!;
    expect(set).toMatch(/^__Host-hb_visitor=v1\.v[A-Za-z0-9_-]{22}\./);
    const { visitor_id } = (await res.json()) as { visitor_id: string };
    expect(set).toContain(`.${visitor_id}.`);
  });

  it("a valid cookie keeps its visitor and sets nothing", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("GET", "/api/v1/session", { cookie: c.header }),
      ENV,
      deps()
    );
    expect(await res.json()).toEqual({ visitor_id: c.id });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("a tampered cookie is 401 and cleared", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("GET", "/api/v1/session", { cookie: `${c.header}x` }),
      ENV,
      deps()
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toMatch(
      /^__Host-hb_visitor=; Path=\/; Max-Age=0/
    );
    expect(await problemOf(res)).toMatchObject({
      type: "/problems/unauthorized"
    });
  });

  it("the handler sees the visitor id; a new visitor's cookie is set on the handler's response", async () => {
    const res = await handleEdge(
      req("GET", "/api/v1/hostnames"),
      ENV,
      deps({ "hostnames.list": ok })
    );
    const body = (await res.json()) as { visitor: string };
    expect(body.visitor).toMatch(/^v/);
    expect(res.headers.get("set-cookie")).toContain(body.visitor);
  });
});

describe("Origin on state-changing requests", () => {
  it.each([
    ["missing", undefined],
    ["cross-site", "https://evil.example-attacker.dev"]
  ])(
    "%s Origin: 403, checked before a visitor is issued",
    async (_label, origin) => {
      const res = await handleEdge(
        req("POST", "/api/v1/sweeps", { origin }),
        ENV,
        deps({ "sweeps.start": ok })
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await problemOf(res)).toMatchObject({
        type: "/problems/forbidden"
      });
    }
  );

  it("same origin passes", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("POST", "/api/v1/sweeps", { origin: BASE, cookie: c.header }),
      ENV,
      deps({ "sweeps.start": ok })
    );
    expect(res.status).toBe(200);
  });

  it("GET needs no Origin", async () => {
    const res = await handleEdge(
      req("GET", "/api/v1/hostnames"),
      ENV,
      deps({ "hostnames.list": ok })
    );
    expect(res.status).toBe(200);
  });
});

describe("routes, bodies and params", () => {
  it("404 and 405 are problems; 405 has Allow", async () => {
    const nf = await handleEdge(req("GET", "/api/v1/nope"), ENV, deps());
    expect(nf.status).toBe(404);
    expect(await problemOf(nf)).toMatchObject({ type: "/problems/not-found" });
    const na = await handleEdge(
      req("DELETE", "/api/v1/sweeps", { origin: BASE }),
      ENV,
      deps()
    );
    expect(na.status).toBe(405);
    expect(na.headers.get("allow")).toBe("POST");
  });

  it("the Milestone 4 routes reach their handlers", async () => {
    const c = await cookieFor();
    for (const [method, path, name, body] of [
      ["PUT", "/api/v1/hostnames/1/release-approval", "hostnames.approve"],
      ["DELETE", "/api/v1/hostnames/1/release-approval", "hostnames.cancel"],
      ["PUT", "/api/v1/hostnames/1/keep", "hostnames.keep", '{"days":7}'],
      ["POST", "/api/v1/sweeps/1/acknowledge", "sweeps.acknowledge"]
    ] as const) {
      const res = await handleEdge(
        req(method, path, { origin: BASE, cookie: c.header, body }),
        ENV,
        deps({ [name]: ok })
      );
      expect(res.status, `${method} ${path}`).toBe(200);
      expect(await res.json()).toMatchObject({
        params: { id: "1" },
        body: body === undefined ? null : { days: 7 }
      });
    }
  });

  it("keep takes a JSON body; approve, cancel and acknowledge do not", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("PUT", "/api/v1/hostnames/1/keep", {
        origin: BASE,
        cookie: c.header
      }),
      ENV,
      deps({ "hostnames.keep": ok })
    );
    expect(res.status).toBe(415);
  });

  it("a body route passes the parsed JSON", async () => {
    const res = await handleEdge(
      req("POST", "/api/v1/hostnames:import", {
        origin: BASE,
        body: '[{"hostname":"a.customer-one.com"}]'
      }),
      ENV,
      deps({ "hostnames.import": ok })
    );
    expect(((await res.json()) as { body: unknown }).body).toEqual([
      { hostname: "a.customer-one.com" }
    ]);
  });

  it("415, 413 and 400 for bad bodies", async () => {
    const d = deps({ "hostnames.import": ok });
    const send = (body: string, type?: string) =>
      handleEdge(
        req("POST", "/api/v1/hostnames:import", { origin: BASE, body, type }),
        ENV,
        d
      );
    expect((await send("[]", "text/plain")).status).toBe(415);
    expect((await send(`[${'"x",'.repeat(40_000)}"x"]`)).status).toBe(413);
    expect((await send("[nope")).status).toBe(400);
  });

  it.each(["0", "abc", "1.5", "01", "-1", "1e3", "99999999999999999"])(
    "id %j is 400",
    async (id) => {
      const res = await handleEdge(
        req("GET", `/api/v1/hostnames/${id}`),
        ENV,
        deps({ "hostnames.get": ok })
      );
      expect(res.status).toBe(400);
      expect(await problemOf(res)).toMatchObject({
        type: "/problems/invalid-request"
      });
    }
  );

  it("a route without a handler yet is 501", async () => {
    const res = await handleEdge(req("GET", "/api/v1/settings"), ENV, deps());
    expect(res.status).toBe(501);
  });

  it("a handler that throws is a 500 that does not leak the message", async () => {
    const boom: ApiHandler = async () => {
      throw new Error("secret internal detail");
    };
    const res = await handleEdge(
      req("GET", "/api/v1/hostnames"),
      ENV,
      deps({ "hostnames.list": boom })
    );
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret internal detail");
  });

  it("API responses are never cached, never sniffed, and carry no CORS headers", async () => {
    const res = await handleEdge(
      req("GET", "/api/v1/hostnames", {
        headers: { origin: "https://evil.example-attacker.dev" }
      }),
      ENV,
      deps({ "hostnames.list": ok })
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("any other path is a 404 problem", async () => {
    const res = await handleEdge(req("GET", "/something"), ENV, deps());
    expect(res.status).toBe(404);
  });
});

describe("/agents", () => {
  const upgrade = { upgrade: "websocket" };

  it("needs a valid cookie: 401", async () => {
    const d = deps();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${newVisitorId()}`),
      ENV,
      d
    );
    expect(res.status).toBe(401);
    expect(d.routeAgent).not.toHaveBeenCalled();
  });

  it("another visitor's agent name: 403", async () => {
    const c = await cookieFor();
    const d = deps();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${newVisitorId()}`, {
        cookie: c.header,
        origin: BASE,
        headers: upgrade
      }),
      ENV,
      d
    );
    expect(res.status).toBe(403);
    expect(d.routeAgent).not.toHaveBeenCalled();
  });

  it.each(["other-agent", "SweepAgent"])(
    "another agent class (%s): 403",
    async (ns) => {
      const c = await cookieFor();
      const res = await handleEdge(
        req("GET", `/agents/${ns}/${c.id}`, { cookie: c.header, origin: BASE }),
        ENV,
        deps()
      );
      expect(res.status).toBe(403);
    }
  );

  it.each([
    ["no Origin", undefined],
    ["a cross-site Origin", "https://evil.example-attacker.dev"]
  ])("a WebSocket upgrade with %s: 403", async (_label, origin) => {
    const c = await cookieFor();
    const d = deps();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${c.id}`, {
        cookie: c.header,
        origin,
        headers: upgrade
      }),
      ENV,
      d
    );
    expect(res.status).toBe(403);
    expect(d.routeAgent).not.toHaveBeenCalled();
  });

  it("an unsafe method without Origin: 403", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("POST", `/agents/sweep-agent/${c.id}/get-messages`, {
        cookie: c.header
      }),
      ENV,
      deps()
    );
    expect(res.status).toBe(403);
  });

  it("own agent, same origin: handed to the agent router", async () => {
    const c = await cookieFor();
    const d = deps();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${c.id}`, {
        cookie: c.header,
        origin: BASE,
        headers: upgrade
      }),
      ENV,
      d
    );
    expect(await res.text()).toBe("agent");
    expect(d.routeAgent).toHaveBeenCalledTimes(1);
  });

  it("the agent router finding nothing is a 404", async () => {
    const c = await cookieFor();
    const res = await handleEdge(
      req("GET", `/agents/sweep-agent/${c.id}`, { cookie: c.header }),
      ENV,
      deps(
        {},
        vi.fn(async () => null)
      )
    );
    expect(res.status).toBe(404);
  });
});
