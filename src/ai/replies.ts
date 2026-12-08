// Fixed chat replies sent without a model call (DESIGN §17): the kill
// switch and the turn limits. Over the WebSocket there is no HTTP status,
// so the answer is an ordinary assistant message with fixed text.
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { CHAT_TURN_LIMITS } from "../config/limits";

const MINUTE = 60_000;

export const KILL_SWITCH_REPLY =
  "Chat is turned off on this deployment right now. Sweeps, the hostname table and the REST API still work.";

function wait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE));
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `about ${Math.round(minutes / 60)} hours`;
}

export { BUDGET_REPLY } from "../core/budget";

export function turnLimitReply(retryAfterMs: number): string {
  const [hour, day] = CHAT_TURN_LIMITS;
  return `Chat limit reached (${hour.max} messages an hour, ${day.max} a day). Try again in ${wait(retryAfterMs)}. Sweeps, the hostname table and the REST API still work.`;
}

/** A complete UI message stream with one text part, stamped with 
ow. */
export function fixedReply(text: string, now: number): Response {
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      writer.write({ type: "start", messageMetadata: { created_at: now } });
      writer.write({ type: "text-start", id: "fixed" });
      writer.write({ type: "text-delta", id: "fixed", delta: text });
      writer.write({ type: "text-end", id: "fixed" });
    }
  });
  return createUIMessageStreamResponse({ stream });
}
