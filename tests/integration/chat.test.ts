// Chat over the agent WebSocket in workerd, with a scripted model in place
// of Workers AI (DESIGN §19). The config declares no AI binding.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_V2 } from "../../src/ai/prompts/system.v2";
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

describe("chat harness", () => {
  it("has no AI binding", () => {
    expect((env as { AI?: unknown }).AI).toBeUndefined();
  });

  it("a scripted reply streams back over the WebSocket", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "Hello from the mock." }]);
    await client.useModel(model);

    client.send(chatRequest("r1", [userMessage("hi")]));
    const frames = await client.response("r1");

    expect(streamedText(frames)).toBe("Hello from the mock.");
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("the stored question and answer carry the server's time", async () => {
    client = await openChat();
    await client.useModel(scriptedModel([{ text: "ok" }]));
    const before = Date.now();
    client.send(
      chatRequest("r1", [{ ...userMessage("hi"), metadata: { created_at: 1 } }])
    );
    await client.response("r1");
    const after = Date.now();
    const stored = (await client.storedMessages()) as {
      role: string;
      metadata?: { created_at?: number };
    }[];
    expect(stored.map((m) => m.role)).toEqual(["user", "assistant"]);
    for (const m of stored) {
      expect(m.metadata?.created_at, m.role).toBeGreaterThanOrEqual(before);
      expect(m.metadata?.created_at, m.role).toBeLessThanOrEqual(after);
    }
  });

  it("after a turn the sender gets the stored history, times included", async () => {
    // The SDK's own broadcast skips the sender, whose copy of its question
    // has no server time.
    client = await openChat();
    await client.useModel(scriptedModel([{ text: "ok" }]));
    const synced = client.waitFor(
      (f) =>
        f.type === "cf_agent_chat_messages" &&
        Array.isArray(f.messages) &&
        f.messages.length === 2
    );
    client.send(chatRequest("r1", [userMessage("hi")]));
    const frame = (await synced) as unknown as {
      messages: { metadata?: { created_at?: unknown } }[];
    };
    for (const m of frame.messages)
      expect(typeof m.metadata?.created_at).toBe("number");
  });

  it("the model is given system.v2", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "ok" }]);
    await client.useModel(model);
    client.send(chatRequest("r1", [userMessage("hi")]));
    await client.response("r1");
    expect(model.doStreamCalls[0].prompt[0]).toEqual({
      role: "system",
      content: SYSTEM_PROMPT_V2
    });
  });
});
