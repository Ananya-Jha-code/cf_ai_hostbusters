// DESIGN §15: the history the model sees, pruned to fit Llama 3.3's
// 24,000-token context. Pure.
//
// - Turns before the newest user message keep only their text. Spike B
//   saw the model replay the previous turn's tool calls on an unrelated
//   prompt; old tool calls and results are also the bulk of the tokens.
//   Facts the model needs again come from calling a tool again (§15 rule
//   1: state a class or finding only from a tool result in this turn).
// - The newest user message and anything after it are kept whole.
// - Older messages are kept newest first, contiguously, while they fit
//   the message and character budgets, and the result starts with a user
//   message.
import type { UIMessage } from "ai";
import {
  CHAT_HISTORY_MAX_CHARS,
  CHAT_HISTORY_MAX_MESSAGES
} from "../config/limits";

function textOnly(m: UIMessage): UIMessage | null {
  const parts = m.parts.filter(
    (p) => p.type === "text" && p.text.trim().length > 0
  );
  return parts.length === 0 ? null : { ...m, parts };
}

function textChars(m: UIMessage): number {
  let n = 0;
  for (const p of m.parts) if (p.type === "text") n += p.text.length;
  return n;
}

export function pruneHistory(messages: readonly UIMessage[]): UIMessage[] {
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      last = i;
      break;
    }
  }
  if (last < 0) return [...messages];

  const current = messages.slice(last);
  const earlier = messages
    .slice(0, last)
    .map(textOnly)
    .filter((m): m is UIMessage => m !== null);

  let count = current.length;
  let chars = current.reduce((n, m) => n + textChars(m), 0);
  let start = earlier.length;
  while (start > 0) {
    const m = earlier[start - 1];
    if (count + 1 > CHAT_HISTORY_MAX_MESSAGES) break;
    if (chars + textChars(m) > CHAT_HISTORY_MAX_CHARS) break;
    count += 1;
    chars += textChars(m);
    start -= 1;
  }
  const kept = earlier.slice(start);
  while (kept.length > 0 && kept[0].role !== "user") kept.shift();
  return [...kept, ...current];
}
