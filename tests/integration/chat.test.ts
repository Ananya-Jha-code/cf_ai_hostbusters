// Chat over the agent WebSocket in workerd, with a scripted model in place
// of Workers AI (DESIGN §19). The config declares no AI binding.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { SYSTEM_PROMPT_V1 } from "../../src/ai/prompts/system.v1";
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

  it("the model is given system.v1", async () => {
    client = await openChat();
    const model = scriptedModel([{ text: "ok" }]);
    await client.useModel(model);
    client.send(chatRequest("r1", [userMessage("hi")]));
    await client.response("r1");
    expect(model.doStreamCalls[0].prompt[0]).toEqual({
      role: "system",
      content: SYSTEM_PROMPT_V1
    });
  });
});
