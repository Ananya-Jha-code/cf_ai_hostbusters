// DESIGN §17: per-IP rate limits through the real Workers Rate Limiting
// bindings (Miniflare), on /api/* through the Worker and on chat turns in
// the agent. Each test uses its own documentation-range IP and spends that
// IP's allowance through the binding first, so the result does not depend
// on timing or on other tests.
import { exports, env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetLimiterWarnings } from "../../src/http/ip-limit";
import { PER_IP_API_LIMIT, PER_IP_CHAT_LIMIT } from "../../src/config/limits";
import type { SweepAgent } from "../../src/server";
import { scriptedModel } from "../helpers/mock-model";
import {
  BASE,
  chatRequest,
  openChat,
  streamedText,
  userMessage,
  type ChatClient
} from "./chat-client";

let client: ChatClient | null = null;
afterEach(() => {
  client?.close();
  client = null;
});

async function spend(
  binding: RateLimit,
  key: string,
  times: number
): Promise<void> {
  for (let i = 0; i < times; i++) await binding.limit({ key });
}

describe("per-IP limit on /api/*", () => {
  it("past the limit: 429 rate-limited with Retry-After; another IP is served", async () => {
    const ip = "198.51.100.21";
    await spend(env.API_RATE_LIMITER, ip, PER_IP_API_LIMIT.limit);
    const res = await exports.default.fetch(`${BASE}/api/v1/session`, {
      headers: { "cf-connecting-ip": ip }
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(res.headers.get("retry-after")).toBe("60");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toMatchObject({
      type: "/problems/rate-limited",
      status: 429
    });

    const other = await exports.default.fetch(`${BASE}/api/v1/session`, {
      headers: { "cf-connecting-ip": "198.51.100.22" }
    });
    expect(other.status).toBe(200);
  });

  it("within the limit, requests are served", async () => {
    const ip = "198.51.100.23";
    await spend(env.API_RATE_LIMITER, ip, PER_IP_API_LIMIT.limit - 1);
    const res = await exports.default.fetch(`${BASE}/api/v1/session`, {
      headers: { "cf-connecting-ip": ip }
    });
    expect(res.status).toBe(200);
  });
});

describe("per-IP limit on chat turns", () => {
  async function turnCount(c: ChatClient): Promise<number> {
    const stub = env.SweepAgent.get(env.SweepAgent.idFromName(c.visitorId));
    return runInDurableObject(
      stub,
      (_agent: SweepAgent, state) =>
        state.storage.sql.exec("SELECT COUNT(*) AS n FROM chat_turns").one()
          .n as number
    );
  }

  async function send(c: ChatClient, id: string, text: string) {
    c.send(chatRequest(id, [...(await c.storedMessages()), userMessage(text)]));
    return c.response(id);
  }

  it("past the limit: the turn is refused before the model and is not counted", async () => {
    const ip = "203.0.113.31";
    client = await openChat({ ip });
    const model = scriptedModel([{ text: "should not be sent" }]);
    await client.useModel(model);
    await spend(env.CHAT_RATE_LIMITER, ip, PER_IP_CHAT_LIMIT.limit);

    const frames = await send(client, "r1", "hello");
    expect(frames.at(-1)).toMatchObject({ done: true, error: true });
    expect(JSON.stringify(frames)).toMatch(
      /too many messages from this network/
    );
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await turnCount(client)).toBe(0);
    // The refused message is not kept.
    expect(await client.storedMessages()).toEqual([]);
  });

  it("the limit is per IP: a chat from another IP goes through", async () => {
    await spend(env.CHAT_RATE_LIMITER, "203.0.113.32", PER_IP_CHAT_LIMIT.limit);
    client = await openChat({ ip: "203.0.113.33" });
    await client.useModel(scriptedModel([{ text: "hello back" }]));
    expect(streamedText(await send(client, "r1", "hello"))).toBe("hello back");
    expect(await turnCount(client)).toBe(1);
  });

  it("without the binding (Workers Free plan): the turn goes on, and a warning is logged", async () => {
    const ip = "203.0.113.34";
    await spend(env.CHAT_RATE_LIMITER, ip, PER_IP_CHAT_LIMIT.limit);
    client = await openChat({ ip });
    // This agent's env without CHAT_RATE_LIMITER, as on a plan without it.
    await runInDurableObject(
      env.SweepAgent.get(env.SweepAgent.idFromName(client.visitorId)),
      (agent: SweepAgent) => {
        const { CHAT_RATE_LIMITER: _gone, ...rest } = (
          agent as unknown as { env: Env }
        ).env;
        Object.defineProperty(agent, "env", {
          value: rest,
          configurable: true,
          writable: true
        });
      }
    );
    resetLimiterWarnings();
    const warn = vi.spyOn(console, "warn");
    await client.useModel(scriptedModel([{ text: "still here" }]));
    expect(streamedText(await send(client, "r1", "hello"))).toBe("still here");
    expect(await turnCount(client)).toBe(1);
    expect(
      warn.mock.calls.some((c) =>
        String(c[0]).includes("CHAT_RATE_LIMITER is missing")
      )
    ).toBe(true);
    warn.mockRestore();
  });
});
