// The answer guards. Llama 3.3 sometimes ends a turn by writing a tool
// call out as JSON text instead of answering: 2 of 3 "List 3 hostnames."
// runs in the spike B rerun (spikes/README.md). Such an answer is shown as
// a fixed message instead. Only an answer that is nothing but the call is
// replaced: at most one lead-in sentence under 120 characters (for example
// "The function call to list 3 hostnames is"), then the JSON object,
// optionally in a code fence, and a final period. An answer with any other
// words is shown as written. Also used by spikes/chat-eval to count these.
// Pure.

export const TOOL_CALL_ANSWER_MESSAGE =
  "No answer: the model wrote out a tool call instead of replying. Please ask again.";

/** Keys a written-out call may have, besides `name`. */
const CALL_KEYS = new Set(["name", "parameters", "arguments", "type"]);

/** A lead-in is one sentence: shorter than this, with no sentence end inside. */
const LEAD_IN_MAX_CHARS = 120;
const SENTENCE_END = /[.!?]\s/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether an assistant answer is only a tool call written as JSON. */
export function isToolCallAnswer(text: string): boolean {
  const t = text.trim().replace(/^<\|python_tag\|>\s*/, "");
  const brace = t.indexOf("{");
  if (brace < 0) return false;
  const lead = t
    .slice(0, brace)
    .replace(/```(?:json)?\s*$/i, "")
    .trim()
    // The lead-in's own closing punctuation does not make a second sentence.
    .replace(/[.:!?]$/, "");
  if (lead.length >= LEAD_IN_MAX_CHARS || SENTENCE_END.test(lead)) return false;
  const body = t
    .slice(brace)
    .replace(/\s*```$/, "")
    .replace(/\.$/, "")
    .trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isRecord(value) || typeof value.name !== "string") return false;
  if (!Object.keys(value).every((k) => CALL_KEYS.has(k))) return false;
  const args = value.parameters ?? value.arguments;
  return isRecord(args);
}

export const UNFINISHED_ANSWER_MESSAGE =
  "This answer didn't finish; please ask again.";

/**
 * Whether a finished assistant message has no answer text: in the spike B
 * rerun on system.v2, every "List 3 hostnames." turn ended on the step
 * limit with tool calls only. The panel shows UNFINISHED_ANSWER_MESSAGE.
 */
export function isUnfinishedAnswer(
  parts: readonly { type: string; text?: string }[]
): boolean {
  return !parts.some(
    (p) =>
      p.type === "text" && typeof p.text === "string" && p.text.trim() !== ""
  );
}
