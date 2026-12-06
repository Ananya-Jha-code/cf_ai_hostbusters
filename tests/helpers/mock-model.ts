// A scripted stand-in for Llama 3.3 (DESIGN §19: chat is tested in the
// Workers runtime with no AI binding). Each model call takes the next
// step from the script: a text reply or one tool call. Every call's
// prompt is kept on the mock (`doStreamCalls`) so tests can assert what
// the model was shown.
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

export type ScriptStep =
  | { text: string }
  | { tool: string; input: Record<string, unknown> | string };

const usage = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined
  },
  outputTokens: { total: 5, text: 5, reasoning: undefined }
};

function partsFor(step: ScriptStep, n: number): StreamPart[] {
  if ("text" in step) {
    return [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: `t${n}` },
      { type: "text-delta", id: `t${n}`, delta: step.text },
      { type: "text-end", id: `t${n}` },
      {
        type: "finish",
        usage,
        finishReason: { unified: "stop", raw: "stop" }
      }
    ] as StreamPart[];
  }
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId: `call_${n}`,
      toolName: step.tool,
      // A string is sent as is, so a test can send malformed JSON.
      input:
        typeof step.input === "string" ? step.input : JSON.stringify(step.input)
    },
    {
      type: "finish",
      usage,
      finishReason: { unified: "tool-calls", raw: "tool_calls" }
    }
  ] as StreamPart[];
}

/**
 * A model that plays `script` in order, one step per call. Past the end
 * of the script it repeats the last step, so a test can show that the
 * step limit, not the script, ends the loop.
 */
export function scriptedModel(script: ScriptStep[]): MockLanguageModelV4 {
  let n = 0;
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-llama",
    doStream: async () => {
      const step = script[Math.min(n, script.length - 1)];
      n += 1;
      return { stream: convertArrayToReadableStream(partsFor(step, n)) };
    }
  });
}
