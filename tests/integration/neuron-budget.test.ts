// The global daily neuron budget (Workers Free plan) in workerd: the
// NeuronBudget Durable Object adds up every model call, resets at 00:00
// UTC, and once CHAT_DAILY_NEURON_BUDGET (8,000 here) is reached chat
// answers with a fixed reply and no model call. Each test charges its own
// NeuronBudget instance (agent.budgetName), so tests in other files that
// chat are not affected.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_NEURONS_PER_CALL_FALLBACK } from "../../src/config/limits";
import { BUDGET_REPLY } from "../../src/core/budget";
import { neuronsFor } from "../../src/core/neurons";
import type { SweepAgent } from "../../src/server";
import { scriptedModel } from "../helpers/mock-model";
import {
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

const budget = (name: string) =>
  env.NEURON_BUDGET.get(env.NEURON_BUDGET.idFromName(name));

const agentOf = (c: ChatClient) =>
  env.SweepAgent.get(env.SweepAgent.idFromName(c.visitorId));

/** A chat whose agent charges the NeuronBudget instance `name`. */
async function chatOn(name: string): Promise<ChatClient> {
  const c = await openChat();
  await runInDurableObject(agentOf(c), (agent: SweepAgent) => {
    agent.budgetName = name;
  });
  return c;
}

async function send(c: ChatClient, id: string, text: string) {
  c.send(chatRequest(id, [...(await c.storedMessages()), userMessage(text)]));
  return c.response(id);
}

async function turnCount(c: ChatClient): Promise<number> {
  return runInDurableObject(
    agentOf(c),
    (_a: SweepAgent, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM chat_turns").one()
        .n as number
  );
}

const T = Date.UTC(2026, 11, 6, 22, 0, 0);
const NEXT_DAY = Date.UTC(2026, 11, 7, 0, 0, 0);

describe("the NeuronBudget Durable Object", () => {
  it("adds up charges, is exhausted at the budget, and resets at 00:00 UTC", async () => {
    const b = budget("nb-direct");
    expect(await b.status(T)).toEqual({
      used: 0,
      budget: 8000,
      exhausted: false,
      resetsAt: NEXT_DAY
    });
    await b.charge(7000, T);
    expect(await b.charge(999, T)).toMatchObject({
      used: 7999,
      exhausted: false
    });
    expect(await b.charge(1, T)).toMatchObject({ used: 8000, exhausted: true });
    // The next UTC day starts from nothing.
    expect(await b.status(NEXT_DAY)).toMatchObject({
      used: 0,
      exhausted: false
    });
    expect(await b.charge(40, NEXT_DAY)).toMatchObject({ used: 40 });
  });
});

describe("chat and the budget", () => {
  it("each model call is charged from the usage the model reported", async () => {
    client = await chatOn("nb-charge");
    await client.useModel(
      scriptedModel([
        { tool: "sweep_summary", input: {} },
        { text: "No sweep yet." }
      ])
    );
    expect(streamedText(await send(client, "r1", "how is the sweep?"))).toBe(
      "No sweep yet."
    );
    // Two model calls, each reporting 10 input and 5 output tokens.
    const s = await budget("nb-charge").status(Date.now());
    expect(s.used).toBeCloseTo(2 * neuronsFor(10, 5), 9);
  });

  it("a model call with no usage reported is charged the fallback, never free", async () => {
    client = await chatOn("nb-fallback");
    await client.useModel(
      scriptedModel([{ text: "hello" }], { reportUsage: false })
    );
    await send(client, "r1", "hello");
    const s = await budget("nb-fallback").status(Date.now());
    expect(s.used).toBe(CHAT_NEURONS_PER_CALL_FALLBACK);
  });

  it("over the budget: the fixed reply, no model call, no turn counted, and the state says so", async () => {
    await budget("nb-spent").charge(8000, Date.now());
    client = await chatOn("nb-spent");
    const model = scriptedModel([{ text: "should not be sent" }]);
    await client.useModel(model);

    const frames = await send(client, "r1", "hello");
    expect(streamedText(frames)).toBe(BUDGET_REPLY);
    expect(BUDGET_REPLY).toBe(
      "Today's free AI budget is used up; it resets at 00:00 UTC. The table, sweeps and approvals still work."
    );
    expect(frames.some((f) => f.error === true)).toBe(false);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await turnCount(client)).toBe(0);

    const state = await runInDurableObject(
      agentOf(client),
      (agent: SweepAgent) => agent.state
    );
    expect(state.chat_budget).toMatchObject({ exhausted: true });
    expect(state.chat_budget!.resets_at).toBeGreaterThan(Date.now());
  });

  it("a turn that starts under the budget finishes; the next one is refused", async () => {
    await budget("nb-edge").charge(8000 - 0.001, Date.now());
    client = await chatOn("nb-edge");
    const model = scriptedModel([{ text: "last one" }]);
    await client.useModel(model);
    expect(streamedText(await send(client, "r1", "hello"))).toBe("last one");
    expect(streamedText(await send(client, "r2", "again"))).toBe(BUDGET_REPLY);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("the budget is shared: one visitor's turns count against another's", async () => {
    const first = await chatOn("nb-shared");
    await first.useModel(scriptedModel([{ text: "a" }]));
    await send(first, "r1", "hello");
    first.close();
    await budget("nb-shared").charge(8000, Date.now());
    client = await chatOn("nb-shared");
    await client.useModel(scriptedModel([{ text: "b" }]));
    expect(streamedText(await send(client, "r1", "hello"))).toBe(BUDGET_REPLY);
  });
});

describe("one log line per chat turn", () => {
  const turnLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith("chat turn:"));

  it("calls, reported tokens, neurons and the budget used; no message content", async () => {
    client = await chatOn("nb-log");
    await client.useModel(
      scriptedModel([
        { tool: "sweep_summary", input: {} },
        { text: "Secret answer text" }
      ])
    );
    const log = vi.spyOn(console, "log");
    await send(client, "r1", "a private question about acme-corp");
    const lines = turnLines(log);
    log.mockRestore();

    const used = (await budget("nb-log").status(Date.now())).used;
    expect(lines).toEqual([
      `chat turn: outcome=finished calls=2 input=20 output=10 neurons=${(2 * neuronsFor(10, 5)).toFixed(1)} budget_used=${used.toFixed(1)}/8000`
    ]);
    expect(lines[0]).not.toMatch(/acme-corp|private|Secret|sweep_summary/);
  });

  it("missing usage is logged as missing", async () => {
    client = await chatOn("nb-log-missing");
    await client.useModel(
      scriptedModel([{ text: "hello" }], { reportUsage: false })
    );
    const log = vi.spyOn(console, "log");
    await send(client, "r1", "hello");
    const lines = turnLines(log);
    log.mockRestore();
    expect(lines).toEqual([
      "chat turn: outcome=finished calls=1 input=missing output=missing neurons=100.0 budget_used=100.0/8000"
    ]);
  });

  it("a turn answered without the model logs 0 calls", async () => {
    await budget("nb-log-spent").charge(8000, Date.now());
    client = await chatOn("nb-log-spent");
    await client.useModel(scriptedModel([{ text: "unused" }]));
    const log = vi.spyOn(console, "log");
    await send(client, "r1", "hello");
    const lines = turnLines(log);
    log.mockRestore();
    expect(lines).toEqual([
      "chat turn: outcome=budget-spent calls=0 input=0 output=0 neurons=0.0 budget_used=8000.0/8000"
    ]);
  });
});
