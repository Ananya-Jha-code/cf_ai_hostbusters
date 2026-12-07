// The browser's path end to end (M3 browser check): settings and rows go
// in through REST /api/v1 with the visitor cookie, and the chat, over the
// agent WebSocket opened with that same cookie, sees them. Guards against
// REST and the WebSocket reaching different agents. The bug report that
// prompted it turned out to be a question asked before the sample was
// loaded; the second case reproduces that answer.
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../../src/seed/sample";
import { scriptedModel } from "../helpers/mock-model";
import {
  BASE,
  chatRequest,
  openChat,
  userMessage,
  type ChatClient
} from "./chat-client";

let clients: ChatClient[] = [];
afterEach(() => {
  for (const c of clients) c.close();
  clients = [];
});

/** A REST call as the browser makes it: same cookie, same-origin Origin. */
function rest(
  c: ChatClient,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return exports.default.fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: {
      cookie: c.cookie,
      origin: BASE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

/** Load sample data's REST calls: settings, then the six rows. */
async function loadSampleOverRest(c: ChatClient): Promise<void> {
  const get = await rest(c, "GET", "/settings");
  expect(get.status).toBe(200);
  const put = await rest(c, "PUT", "/settings", SAMPLE_SETTINGS, {
    "if-match": get.headers.get("etag")!
  });
  expect(put.status).toBe(200);
  const imp = await rest(
    c,
    "POST",
    "/hostnames:import",
    SAMPLE_ROWS.map(({ hostname, customer_status, customer_ref }) => ({
      hostname,
      customer_status,
      customer_ref
    }))
  );
  expect(imp.status).toBe(200);
}

/** One chat turn whose model calls list_hostnames with `input`. */
async function listOverChat(c: ChatClient, input: Record<string, unknown>) {
  const model = scriptedModel([
    { tool: "list_hostnames", input },
    { text: "done" }
  ]);
  await c.useModel(model);
  c.send(chatRequest("r1", [userMessage("which hostnames?")]));
  await c.response("r1");
  const result = model.doStreamCalls[1].prompt
    .flatMap((m) => (m.role === "tool" ? m.content : []))
    .find((p) => p.type === "tool-result") as unknown as {
    output: { value: { total: number; items: { hostname: string }[] } };
  };
  return result.output.value;
}

describe("REST and chat reach the same agent", () => {
  it("rows imported over REST are listed by the chat", async () => {
    const c = await openChat();
    clients.push(c);
    await loadSampleOverRest(c);

    const listed = await rest(c, "GET", "/hostnames");
    expect(listed.status).toBe(200);
    const page = (await listed.json()) as { items: unknown[] };
    expect(page.items).toHaveLength(SAMPLE_ROWS.length);

    const value = await listOverChat(c, {});
    expect(value.total).toBe(SAMPLE_ROWS.length);
    expect(value.items.map((i) => i.hostname).sort()).toEqual(
      SAMPLE_ROWS.map((r) => r.hostname).sort()
    );
  });

  it("before any check, a class filter finds nothing (the reported answer)", async () => {
    const c = await openChat();
    clients.push(c);
    await loadSampleOverRest(c);
    const value = await listOverChat(c, { state: "captive" });
    expect(value).toMatchObject({ total: 0, items: [] });
  });
});
