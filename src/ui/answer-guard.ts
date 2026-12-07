// The answer guard. Llama 3.3 sometimes ends a turn by writing a tool call
// out as JSON text instead of answering: 2 of 3 "List 3 hostnames." runs
// in the spike B rerun (spikes/README.md). Such an answer is shown as a
// fixed message instead. Only an answer that is nothing but the call
// (allowing a short lead-in such as "The function call is:", a code
// fence and a final period) is replaced; an answer with other words is
// shown as written. Also used by spikes/chat-eval to count these. Pure.

export const TOOL_CALL_ANSWER_MESSAGE =
  "No answer: the model wrote out a tool call instead of replying. Please ask again.";

/** Keys a written-out call may have, besides `name`. */
const CALL_KEYS = new Set(["name", "parameters", "arguments", "type"]);

const LEAD_IN =
  /^(?:<\|python_tag\|>\s*)?(?:(?:here is|here's)\s+)?(?:the\s+)?(?:(?:function|tool)\s+call(?:\s+is)?\s*:?\s*)?/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether an assistant answer is only a tool call written as JSON. */
export function isToolCallAnswer(text: string): boolean {
  let t = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fenced) t = fenced[1];
  t = t.replace(LEAD_IN, "").replace(/\.$/, "").trim();
  if (!t.startsWith("{")) return false;
  let value: unknown;
  try {
    value = JSON.parse(t);
  } catch {
    return false;
  }
  if (!isRecord(value) || typeof value.name !== "string") return false;
  if (!Object.keys(value).every((k) => CALL_KEYS.has(k))) return false;
  const args = value.parameters ?? value.arguments;
  return isRecord(args);
}
