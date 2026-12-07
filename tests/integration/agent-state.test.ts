// DESIGN §11 in workerd: the server pushes the hostname summary and sweep
// progress over the agent WebSocket after every write the table shows.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentState } from "../../src/agent/state";
import { scriptedModel } from "../helpers/mock-model";
import {
  BASE,
  chatRequest,
  openChat,
  userMessage,
  type ChatClient,
  type Frame
} from "./chat-client";
import { exports } from "cloudflare:workers";

let client: ChatClient | null = null;
afterEach(() => {
  client?.close();
  client = null;
  vi.restoreAllMocks();
});

const isState = (f: Frame) => f.type === "cf_agent_state";
const stateOf = (f: Frame) => f.state as AgentState;

function api(
  c: ChatClient,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return exports.default.fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: {
      cookie: c.cookie,
      origin: BASE,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

/** Every DoH query answers NXDOMAIN, built fresh per call. */
function mockDohNxdomain() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input as RequestInfo, init).url);
    const name = url.searchParams.get("name")!;
    const type = { A: 1, AAAA: 28, NS: 2, CNAME: 5 }[
      url.searchParams.get("type")!
    ]!;
    return Response.json({ Status: 3, TC: false, Question: [{ name, type }] });
  });
}

describe("agent state sync", () => {
  it("a REST import pushes new counts with a higher change", async () => {
    client = await openChat();
    const before = client.frames.filter(isState).at(-1);
    const pushed = client.waitFor((f) => isState(f) && stateOf(f).total === 2);
    const res = await api(client, "POST", "/hostnames:import", [
      { hostname: "a.customer-a.com" },
      { hostname: "b.customer-b.com", customer_status: "churned" }
    ]);
    expect(res.status).toBe(200);
    await res.text();
    const s = stateOf(await pushed);
    expect(s.counts.unknown).toBe(2);
    expect(s.change).toBeGreaterThan(before ? stateOf(before).change : 0);
  });

  it("a finished check and sweep are pushed", async () => {
    mockDohNxdomain();
    client = await openChat();
    const settings = await api(
      client,
      "PUT",
      "/settings",
      {
        saas_target: "customers.saas-provider.com",
        apex_ips: [],
        grace_days_abandoned: 7,
        grace_days_captive: 1,
        demo_mode: false,
        inventory_source: "manual"
      },
      { "if-match": '"settings.0"' }
    );
    expect(settings.status).toBe(200);
    await settings.text();
    const imported = await api(client, "POST", "/hostnames:import", [
      { hostname: "gone.customer-c.com", customer_status: "churned" }
    ]);
    await imported.text();

    const done = client.waitFor(
      (f) => isState(f) && stateOf(f).sweep?.status === "finished",
      15_000
    );
    const started = await api(client, "POST", "/sweeps");
    expect(started.status).toBe(202);
    await started.text();
    const s = stateOf(await done);
    expect(s.counts.abandoned).toBe(1);
    expect(s.sweep).toMatchObject({
      total: 1,
      checked: 1,
      by_class: { abandoned: 1 }
    });
  }, 30_000);

  it("an import by the chat tool is pushed", async () => {
    client = await openChat();
    await client.useModel(
      scriptedModel([
        { tool: "import_hostnames", input: { hostnames: "x.customer-x.com" } },
        { text: "added" }
      ])
    );
    const pushed = client.waitFor((f) => isState(f) && stateOf(f).total === 1);
    client.send(chatRequest("r1", [userMessage("add x.customer-x.com")]));
    await client.response("r1");
    expect(stateOf(await pushed).counts.unknown).toBe(1);
  });

  it("a new connection gets the current state", async () => {
    client = await openChat();
    const res = await api(client, "POST", "/hostnames:import", [
      { hostname: "c.customer-c.com" }
    ]);
    await res.text();
    // A second connection for the same visitor.
    const again = await exports.default.fetch(
      `${BASE}/agents/sweep-agent/${client.visitorId}`,
      {
        headers: { upgrade: "websocket", origin: BASE, cookie: client.cookie }
      }
    );
    const ws = again.webSocket!;
    const first = new Promise<AgentState>((resolve) => {
      ws.addEventListener("message", (e) => {
        const f = JSON.parse(String(e.data)) as Frame;
        if (isState(f)) resolve(stateOf(f));
      });
    });
    ws.accept();
    expect((await first).total).toBe(1);
    ws.close();
  });
});
