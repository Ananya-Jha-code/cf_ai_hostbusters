// A minimal chat client for integration tests: a new visitor, the agent
// WebSocket opened through the real edge (cookie, Origin, agent name),
// and raw protocol frames, so tests can send what a forged browser would.
import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { LanguageModel } from "ai";
import type { SweepAgent } from "../../src/server";

export const BASE = "https://hostbusters.example-host.dev";

export type Frame = { type: string; [key: string]: unknown };

export type ChatClient = {
  visitorId: string;
  cookie: string;
  ws: WebSocket;
  /** Every frame received so far, parsed. */
  frames: Frame[];
  send(frame: unknown): void;
  /** Resolves with the first frame from now on that matches. */
  waitFor(match: (f: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
  /** Resolves with the response frames for `id`, ending with `done`. */
  response(id: string, timeoutMs?: number): Promise<Frame[]>;
  /** Replaces the agent's model for as long as the instance lives. */
  useModel(model: LanguageModel): Promise<void>;
  /** The chat history as the agent stores it. */
  storedMessages(): Promise<{ id: string; role: string; parts: unknown[] }[]>;
  close(): void;
};

/**
 * A documentation-range IPv6 address of its own: the per-IP limits (§17)
 * are shared by every test file in this Miniflare, so each chat client
 * comes from a different IP unless a test names one.
 */
function randomIp(): string {
  const b = crypto.getRandomValues(new Uint16Array(4));
  return `2001:db8::${[...b].map((n) => n.toString(16)).join(":")}`;
}

/** `ip`: the CF-Connecting-IP the connection comes from (§17 chat limit). */
export async function openChat(
  options: { ip?: string } = {}
): Promise<ChatClient> {
  const ipHeader: Record<string, string> = {
    "cf-connecting-ip": options.ip ?? randomIp()
  };
  const s = await exports.default.fetch(`${BASE}/api/v1/session`, {
    headers: ipHeader
  });
  const { visitor_id: visitorId } = (await s.json()) as { visitor_id: string };
  const cookie = s.headers.get("set-cookie")!.split(";")[0];

  const res = await exports.default.fetch(
    `${BASE}/agents/sweep-agent/${visitorId}`,
    { headers: { upgrade: "websocket", origin: BASE, cookie, ...ipHeader } }
  );
  if (res.status !== 101) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket!;
  const frames: Frame[] = [];
  const waiters = new Set<() => void>();
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    frames.push(JSON.parse(e.data) as Frame);
    for (const w of waiters) w();
  });
  ws.accept();
  const stub = () => env.SweepAgent.get(env.SweepAgent.idFromName(visitorId));

  return {
    visitorId,
    cookie,
    ws,
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    waitFor: (match, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const from = frames.length;
        const check = () => {
          const hit = frames.slice(from).find(match);
          if (hit) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(hit);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no matching frame in ${timeoutMs} ms`));
        }, timeoutMs);
        waiters.add(check);
      }),
    response: (id, timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const check = () => {
          const mine = frames.filter(
            (f) => f.type === "cf_agent_use_chat_response" && f.id === id
          );
          if (mine.some((f) => f.done === true)) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(mine);
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no done frame for ${id} in ${timeoutMs} ms`));
        }, timeoutMs);
        waiters.add(check);
        check();
      }),
    useModel: async (model) => {
      await runInDurableObject(stub(), (agent: SweepAgent) => {
        agent.chatModel = () => model;
      });
    },
    storedMessages: () =>
      runInDurableObject(stub(), (agent: SweepAgent) =>
        // A plain copy: the instance's objects stay inside the object.
        JSON.parse(JSON.stringify(agent.messages))
      ),
    close: () => ws.close()
  };
}

let seq = 0;

/** A user message as the browser's `useAgentChat` builds it. */
export function userMessage(text: string, id = `u${++seq}`) {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

/** A `cf_agent_use_chat_request` frame, as the SDK's transport sends it. */
export function chatRequest(
  id: string,
  messages: unknown[],
  extra: Record<string, unknown> = {}
) {
  return {
    type: "cf_agent_use_chat_request",
    id,
    init: {
      method: "POST",
      body: JSON.stringify({ messages, trigger: "submit-message", ...extra })
    }
  };
}

/** The assistant text streamed in a response's chunks. */
export function streamedText(frames: Frame[]): string {
  let text = "";
  for (const f of frames) {
    // An error frame's body is plain text, not a chunk.
    if (f.error === true) continue;
    if (typeof f.body !== "string" || f.body === "") continue;
    const chunk = JSON.parse(f.body) as { type: string; delta?: string };
    if (chunk.type === "text-delta") text += chunk.delta ?? "";
  }
  return text;
}
