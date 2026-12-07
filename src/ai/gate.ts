// DESIGN §15: the server owns chat history. The chat SDK, left alone,
// saves whatever message list the browser sends (and deletes stored rows
// the browser left out), writes client message lists directly, and takes
// tool results and client tool definitions from the browser. This gate
// sees every WebSocket text frame before the SDK does and decides:
//
// - a chat request is rebuilt as the stored history plus exactly one new
//   user message, text only and capped; nothing else from the browser
//   (client tools, custom body fields, metadata, regenerate) gets through;
//   the new message is stamped with the server's time (shown in the chat);
// - a client history write, tool result or tool approval is dropped:
//   HostBusters has no client tools and no tool that needs approval;
// - clear, cancel and stream resume pass, as do frames the chat protocol
//   does not own (RPC, state), which the Agent base class handles.
//
// Pure: the caller supplies the stored messages and acts on the decision.
import {
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_MESSAGE_ID_MAX_CHARS
} from "../config/limits";

/**
 * Wire types of the chat protocol (`CHAT_MESSAGE_TYPES` in `agents/chat`).
 * Copied so this module stays free of the SDK; an integration test checks
 * they still match the SDK's values.
 */
export const WIRE = {
  USE_CHAT_REQUEST: "cf_agent_use_chat_request",
  USE_CHAT_RESPONSE: "cf_agent_use_chat_response",
  CHAT_MESSAGES: "cf_agent_chat_messages",
  CHAT_CLEAR: "cf_agent_chat_clear",
  CHAT_REQUEST_CANCEL: "cf_agent_chat_request_cancel",
  STREAM_RESUME_REQUEST: "cf_agent_stream_resume_request",
  STREAM_RESUME_ACK: "cf_agent_stream_resume_ack",
  TOOL_RESULT: "cf_agent_tool_result",
  TOOL_APPROVAL: "cf_agent_tool_approval"
} as const;

/** The parts of a stored message the gate reads; stored messages pass through whole. */
export type StoredMessage = { id: string; role: string; parts: unknown[] };

export type GateDecision =
  /** Hand the frame to the SDK unchanged. */
  | { action: "pass" }
  /** Hand this frame to the SDK instead. */
  | { action: "rewrite"; frame: string; id: string }
  /** A chat request that is not accepted: answer `id` with an error and resync. */
  | { action: "refuse"; id: string; reason: string }
  /** Ignore the frame (and resync the sender's history). */
  | { action: "drop"; reason: string };

type NewUserMessage = {
  id: string;
  role: "user";
  parts: [{ type: "text"; text: string }];
  /** Server time, ms since the epoch. The client's metadata is never kept. */
  metadata: { created_at: number };
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * The one new user message in `messages` (ids not in `stored`), rebuilt
 * from its text parts only, or the reason it is refused.
 */
function newUserMessage(
  messages: unknown[],
  stored: readonly StoredMessage[],
  now: number
): NewUserMessage | string {
  const storedIds = new Set(stored.map((m) => m.id));
  const fresh = messages.filter(
    (m) => !(isRecord(m) && typeof m.id === "string" && storedIds.has(m.id))
  );
  if (fresh.length !== 1) return "exactly one new message is accepted";
  const m = fresh[0];
  if (!isRecord(m)) return "a message must be an object";
  if (
    typeof m.id !== "string" ||
    m.id.length === 0 ||
    m.id.length > CHAT_MESSAGE_ID_MAX_CHARS
  )
    return "a message needs a short id";
  if (m.role !== "user") return "only a user message is accepted";
  if (!Array.isArray(m.parts)) return "message parts must be a list";
  const texts: string[] = [];
  for (const p of m.parts) {
    if (!isRecord(p) || p.type !== "text" || typeof p.text !== "string")
      return "only text is accepted";
    texts.push(p.text);
  }
  const text = texts.join("\n");
  if (text.trim().length === 0) return "the message is empty";
  if (text.length > CHAT_MESSAGE_MAX_CHARS)
    return `a message is at most ${CHAT_MESSAGE_MAX_CHARS} characters`;
  return {
    id: m.id,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { created_at: now }
  };
}

function gateChatRequest(
  frame: Record<string, unknown>,
  stored: readonly StoredMessage[],
  now: number
): GateDecision {
  const id = frame.id;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > CHAT_MESSAGE_ID_MAX_CHARS
  )
    return { action: "drop", reason: "a chat request needs an id" };
  const refuse = (reason: string): GateDecision => ({
    action: "refuse",
    id,
    reason
  });

  const init = frame.init;
  if (!isRecord(init) || typeof init.body !== "string")
    return refuse("the request has no body");
  let body: unknown;
  try {
    body = JSON.parse(init.body);
  } catch {
    return refuse("the request body is not JSON");
  }
  if (!isRecord(body) || !Array.isArray(body.messages))
    return refuse("the request has no message list");
  if (body.trigger !== undefined && body.trigger !== "submit-message")
    return refuse("only new messages are accepted");

  const added = newUserMessage(body.messages, stored, now);
  if (typeof added === "string") return refuse(added);

  return {
    action: "rewrite",
    id,
    frame: JSON.stringify({
      type: WIRE.USE_CHAT_REQUEST,
      id,
      init: {
        method: "POST",
        body: JSON.stringify({
          messages: [...stored, added],
          trigger: "submit-message"
        })
      }
    })
  };
}

export function admitChatFrame(
  raw: string,
  stored: readonly StoredMessage[],
  now: number
): GateDecision {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return { action: "pass" };
  }
  if (!isRecord(frame)) return { action: "pass" };
  switch (frame.type) {
    case WIRE.USE_CHAT_REQUEST:
      return gateChatRequest(frame, stored, now);
    case WIRE.CHAT_MESSAGES:
      return {
        action: "drop",
        reason: "chat history is written by the server"
      };
    case WIRE.TOOL_RESULT:
      return { action: "drop", reason: "there are no client tools" };
    case WIRE.TOOL_APPROVAL:
      return { action: "drop", reason: "no tool needs approval in chat" };
    default:
      return { action: "pass" };
  }
}
