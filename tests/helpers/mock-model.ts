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

/** What every scripted call reports: 10 input and 5 output tokens. */
export const MOCK_USAGE = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined
  },
  outputTokens: { total: 5, text: 5, reasoning: undefined }
};

/** A provider that reports no token counts at all. */
const NO_USAGE = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined }
};

function partsFor(
  step: ScriptStep,
  n: number,
  usage: typeof MOCK_USAGE | typeof NO_USAGE
): StreamPart[] {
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
export function scriptedModel(
  script: ScriptStep[],
  options: { reportUsage?: boolean } = {}
): MockLanguageModelV4 {
  const usage = options.reportUsage === false ? NO_USAGE : MOCK_USAGE;
  let n = 0;
  return new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock-llama",
    doStream: async () => {
      const step = script[Math.min(n, script.length - 1)];
      n += 1;
      return {
        stream: convertArrayToReadableStream(partsFor(step, n, usage))
      };
    }
  });
}
