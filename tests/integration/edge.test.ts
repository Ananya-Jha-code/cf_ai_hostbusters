// The edge pipeline wired into the real Worker, in workerd (DESIGN §9,
// §11, §17): WebCrypto signing, the agents SDK router, WebSocket upgrades,
// and the client-state guard. COOKIE_SECRET is the fixed test binding.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName, type Connection } from "agents";
import { describe, expect, it } from "vitest";
import type { SweepAgent } from "../../src/server";

const BASE = "https://hostbusters.example-host.dev";

async function session(cookie?: string) {
  const res = await exports.default.fetch(`${BASE}/api/v1/session`, {
    headers: cookie ? { cookie } : {}
  });
  const body = (await res.json()) as { visitor_id: string };
  return {
    res,
    visitorId: body.visitor_id,
    setCookie: res.headers.get("set-cookie")
  };
}

function cookieHeader(setCookie: string): string {
  return setCookie.split(";")[0];
}

describe("visitor cookie in workerd", () => {
  it("is issued on the first request and accepted after", async () => {
    const first = await session();
    expect(first.res.status).toBe(200);
    expect(first.setCookie).toMatch(
      /^__Host-hb_visitor=v1\.v[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax$/
    );

    const again = await session(cookieHeader(first.setCookie!));
    expect(again.visitorId).toBe(first.visitorId);
    expect(again.setCookie).toBeNull();
  });

  it("a tampered cookie is 401 and cleared", async () => {
    const first = await session();
    const res = await exports.default.fetch(`${BASE}/api/v1/session`, {
      headers: { cookie: `${cookieHeader(first.setCookie!)}A` }
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    await res.text();
  });
});

describe("/agents in workerd", () => {
  it("own agent, same origin: the WebSocket upgrade reaches the agent", async () => {
    const { visitorId, setCookie } = await session();
    const res = await exports.default.fetch(
      `${BASE}/agents/sweep-agent/${visitorId}`,
      {
        headers: {
          upgrade: "websocket",
          origin: BASE,
          cookie: cookieHeader(setCookie!)
        }
      }
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    ws.close();
  });

  it("another visitor's agent: 403", async () => {
    const mine = await session();
    const theirs = await session();
    const res = await exports.default.fetch(
      `${BASE}/agents/sweep-agent/${theirs.visitorId}`,
      {
        headers: {
          upgrade: "websocket",
          origin: BASE,
          cookie: cookieHeader(mine.setCookie!)
        }
      }
    );
    expect(res.status).toBe(403);
    await res.text();
  });

  it("a cross-site WebSocket upgrade: 403", async () => {
    const { visitorId, setCookie } = await session();
    const res = await exports.default.fetch(
      `${BASE}/agents/sweep-agent/${visitorId}`,
      {
        headers: {
          upgrade: "websocket",
          origin: "https://evil.example-attacker.dev",
          cookie: cookieHeader(setCookie!)
        }
      }
    );
    expect(res.status).toBe(403);
    await res.text();
  });
});

describe("agent state is server-written only", () => {
  it("refuses a client's state update and allows the server's", async () => {
    const stub = await getAgentByName(
      env.SweepAgent,
      "vStateGuardTest0000000000"
    );
    await runInDurableObject(stub, (agent: SweepAgent) => {
      expect(() => agent.validateStateChange({}, {} as Connection)).toThrow(
        /read-only/
      );
      expect(() => agent.validateStateChange({}, "server")).not.toThrow();
    });
  });
});
