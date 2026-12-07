// DESIGN §15 and §17 in workerd: the kill switch, per-visitor turn
// limits, the step limit and history pruning, with a scripted model.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MAX_STEPS
} from "../../src/config/limits";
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

/** A server tool that runs without settings or rows. */
const REAL_TOOL = { name: "sweep_summary", input: {} };

const MIN = 60_000;
const HOUR = 60 * MIN;

const stubFor = (c: ChatClient) =>
  env.SweepAgent.get(env.SweepAgent.idFromName(c.visitorId));

/** Runs SQL inside the visitor's agent and returns plain rows. */
function sql<T>(
  c: ChatClient,
  query: string,
  ...args: unknown[]
): Promise<T[]> {
  return runInDurableObject(
    stubFor(c),
    (_agent: SweepAgent, state) =>
      state.storage.sql.exec(query, ...args).toArray() as T[]
  );
}

async function turnCount(c: ChatClient): Promise<number> {
  const rows = await sql<{ n: number }>(
    c,
    "SELECT COUNT(*) AS n FROM chat_turns"
  );
  return rows[0].n;
}

async function setKillSwitch(c: ChatClient, value: string): Promise<void> {
  await runInDurableObject(stubFor(c), (agent: SweepAgent) => {
    const e = (agent as unknown as { env: Env }).env;
    Object.defineProperty(agent, "env", {
      value: { ...e, AI_KILL_SWITCH: value },
      configurable: true,
      writable: true
    });
  });
}

async function send(c: ChatClient, id: string, text: string) {
  c.send(chatRequest(id, [...(await c.storedMessages()), userMessage(text)]));
  return c.response(id);
}

describe("AI_KILL_SWITCH", () => {
  it("on: a fixed reply, no model call and no turn counted; off again: chat works", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "model reply" }]);
    await client.useModel(model);

    await setKillSwitch(client, "true");
    const off = await send(client, "r1", "hello");
    expect(streamedText(off)).toMatch(/chat is turned off/i);
    expect(off.at(-1)).toMatchObject({ done: true });
    expect(off.some((f) => f.error === true)).toBe(false);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await turnCount(client)).toBe(0);
    // The fixed reply is stamped like a model answer.
    const [, reply] = (await client.storedMessages()) as {
      metadata?: { created_at?: unknown };
    }[];
    expect(typeof reply.metadata?.created_at).toBe("number");

    await setKillSwitch(client, "false");
    expect(streamedText(await send(client, "r2", "hello again"))).toBe(
      "model reply"
    );
    expect(model.doStreamCalls).toHaveLength(1);
  });
});

describe("turn limits", () => {
  it("a turn is counted", async () => {
    client = await openChat();
    await client.useModel(scriptedModel([{ text: "ok" }]));
    await send(client, "r1", "hello");
    expect(await turnCount(client)).toBe(1);
  });

  it("20 turns in the last hour: a fixed reply with no model call", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "should not be sent" }]);
    await client.useModel(model);
    const now = Date.now();
    for (let i = 0; i < 20; i++) {
      await sql(
        client,
        "INSERT INTO chat_turns (at) VALUES (?)",
        now - i * MIN
      );
    }
    const frames = await send(client, "r1", "one more");
    // The oldest of the 20 is 19 minutes old, so the wait is about 41 minutes.
    expect(streamedText(frames)).toMatch(/chat limit reached.*41 minutes/i);
    expect(model.doStreamCalls).toHaveLength(0);
    expect(await turnCount(client)).toBe(20);
  });

  it("100 turns in the last day: refused although the last hour was quiet", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "should not be sent" }]);
    await client.useModel(model);
    const now = Date.now();
    for (let i = 0; i < 100; i++) {
      await sql(
        client,
        "INSERT INTO chat_turns (at) VALUES (?)",
        now - 2 * HOUR - i * 12 * MIN
      );
    }
    const frames = await send(client, "r1", "one more");
    expect(streamedText(frames)).toMatch(/chat limit reached/i);
    expect(model.doStreamCalls).toHaveLength(0);
  });
});

describe("one turn", () => {
  it(`stops after ${CHAT_MAX_STEPS} model calls when the model keeps calling tools`, async () => {
    client = await openChat();
    // Repeats forever: only the step limit ends the loop.
    const model = scriptedModel([{ tool: "no_such_tool", input: {} }]);
    await client.useModel(model);
    const frames = await send(client, "r1", "loop");
    expect(frames.at(-1)).toMatchObject({ done: true });
    expect(model.doStreamCalls).toHaveLength(CHAT_MAX_STEPS);
  });

  it("caps the answer length", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "ok" }]);
    await client.useModel(model);
    await send(client, "r1", "hello");
    expect(model.doStreamCalls[0].maxOutputTokens).toBe(CHAT_MAX_OUTPUT_TOKENS);
  });

  it.each([
    ["ended with an answer", [{ text: "first answer" }]],
    // The step limit can end a turn on a tool result with no answer. The
    // SDK's pruneMessages("before-last-2-messages") keeps those calls.
    ["ended on a tool result", [{ text: "" }]]
  ])(
    "an earlier turn's tool calls are not shown to the model again (%s)",
    async (_label, rest) => {
      // Spike B: the model replayed the previous turn's calculate call.
      // A real tool: a call to an unknown tool never reaches the prompt.
      client = await openChat();
      const model = scriptedModel([
        { tool: REAL_TOOL.name, input: REAL_TOOL.input },
        ...rest,
        { text: "second answer" }
      ]);
      await client.useModel(model);
      await send(client, "r1", "what is 100 times 2");
      expect(JSON.stringify(await client.storedMessages())).toContain(
        "output-available"
      );

      await send(client, "r2", "introduce yourself");
      const prompt = model.doStreamCalls.at(-1)!.prompt;
      const partTypes = prompt.flatMap((m) =>
        Array.isArray(m.content) ? m.content.map((p) => p.type) : []
      );
      expect(partTypes).not.toContain("tool-call");
      expect(partTypes).not.toContain("tool-result");
      // The system prompt names every tool; the conversation must not.
      const conversation = prompt.filter((m) => m.role !== "system");
      expect(JSON.stringify(conversation)).not.toContain(REAL_TOOL.name);
      // A turn whose only content was tool calls leaves nothing behind (the
      // SDK's pruneMessages left an empty assistant message).
      const empty = prompt.filter(
        (m) => Array.isArray(m.content) && m.content.length === 0
      );
      expect(empty).toEqual([]);
    }
  );
});
