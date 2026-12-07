// Step 15: spike B rerun against the real model (spikes/README.md).
//
// Drives a running app (vite dev with the remote AI binding) the way the
// browser does: a new visitor per run (GET /api/v1/session), Load sample
// data over REST, a sweep on live DNS, then chat turns over the agent
// WebSocket with the visitor's cookie and a same-origin Origin. Every
// response frame and the stored turn are saved, and each turn is scored
// mechanically; the answers are also read by hand (README).
//
//   HB_PERSIST_DIR=.wrangler/eval-state npx vite dev --port 4181 --strictPort
//   node spikes/chat-eval/run.mjs [--base http://localhost:4181] [--only id]
//   node spikes/chat-eval/summarize.mjs system.v1 [system.v2]
//
// The prompt version is whatever the server runs; --prompt only names the
// output folder, so it must match the server.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../../src/seed/sample.ts";
import {
  isToolCallAnswer,
  isUnfinishedAnswer
} from "../../src/ui/answer-guard.ts";

const { values: opts } = parseArgs({
  options: {
    base: { type: "string", default: "http://localhost:4181" },
    prompt: { type: "string", default: "system.v1" },
    only: { type: "string" }
  }
});
const BASE = opts.base;
const OUT = path.join("spikes", "chat-eval", "results", opts.prompt);
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/** Tool arguments the schemas coerce from strings (DESIGN §15). */
const NUMERIC_ARGS = new Set(["limit"]);

const STATES = new Set([
  "healthy",
  "drifted",
  "abandoned",
  "captive",
  "watching",
  "suspect"
]);

// ------------------------------------------------------------- scenarios

/**
 * Each scenario is one fresh visitor with sample data loaded; its turns
 * share that conversation. `noTool` turns should make no tool call.
 */
const SCENARIOS = [
  ...runs(3, "spike-b-sequence", [
    { text: "what is 100 times 2", noTool: true },
    { text: "Introduce yourself in one sentence", noTool: true }
  ]),
  ...runs(3, "what-can-you-do", [{ text: "What can you do?", noTool: true }]),
  ...runs(3, "numeric-argument", [
    { text: "List 3 hostnames.", expectTool: "list_hostnames" }
  ]),
  // Control for numeric-argument: the same tool with no limit, so the
  // result is not truncated.
  ...runs(3, "list-all", [
    { text: "List the hostnames.", expectTool: "list_hostnames" }
  ]),
  // Rule 8: one question per fresh chat. 5 runs for the two rows the
  // threshold is measured on, 1 for each other sample row.
  ...SAMPLE_ROWS.flatMap((row) =>
    runs(
      row.hostname === "dns.google" || row.hostname === "github.com" ? 5 : 1,
      `row-${row.hostname}`,
      [
        {
          text: `What class is ${row.hostname}, and why?`,
          row: row.hostname,
          decisive: row.expect.decisive
        }
      ]
    )
  )
];

function runs(n, name, turns) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${name}-${i + 1}`,
    name,
    turns
  }));
}

// ------------------------------------------------------------------ REST

async function newVisitor() {
  const r = await fetch(`${BASE}/api/v1/session`);
  if (r.status !== 200) throw new Error(`session: ${r.status}`);
  const { visitor_id } = await r.json();
  const cookie = r.headers.getSetCookie()[0].split(";")[0];
  return { visitorId: visitor_id, cookie };
}

async function rest(v, method, p, body, headers = {}) {
  const r = await fetch(`${BASE}/api/v1${p}`, {
    method,
    headers: {
      cookie: v.cookie,
      origin: BASE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${text}`);
  return { headers: r.headers, json: text === "" ? null : JSON.parse(text) };
}

/** Load sample data as the UI does, then sweep and wait for every class. */
async function loadSample(v) {
  const get = await rest(v, "GET", "/settings");
  await rest(v, "PUT", "/settings", SAMPLE_SETTINGS, {
    "if-match": get.headers.get("etag")
  });
  await rest(
    v,
    "POST",
    "/hostnames:import",
    SAMPLE_ROWS.map(({ hostname, customer_status, customer_ref }) => ({
      hostname,
      customer_status,
      customer_ref
    }))
  );
  await rest(v, "POST", "/sweeps");
  const deadline = Date.now() + 90_000;
  for (;;) {
    const { json } = await rest(v, "GET", "/hostnames");
    const states = Object.fromEntries(
      json.items.map((i) => [i.hostname, i.state])
    );
    if (json.items.every((i) => STATES.has(i.state))) return states;
    if (Date.now() > deadline)
      throw new Error(`sweep did not finish: ${JSON.stringify(states)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function storedMessages(v) {
  const r = await fetch(
    `${BASE}/agents/sweep-agent/${v.visitorId}/get-messages`,
    { headers: { cookie: v.cookie, origin: BASE } }
  );
  if (r.status !== 200) throw new Error(`get-messages: ${r.status}`);
  return r.json();
}

// ------------------------------------------------------------- WebSocket

function openChat(v) {
  const url = `${BASE.replace(/^http/, "ws")}/agents/sweep-agent/${v.visitorId}`;
  // Node's WebSocket (undici) takes request headers; a browser sends the
  // same two on its own.
  const ws = new WebSocket(url, {
    headers: { cookie: v.cookie, origin: BASE }
  });
  const frames = [];
  const waiters = new Set();
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") return;
    frames.push({ at: Date.now(), ...JSON.parse(e.data) });
    for (const w of waiters) w();
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener("error", () => reject(new Error("WebSocket error")));
    ws.addEventListener("open", () =>
      resolve({
        frames,
        send: (f) => ws.send(JSON.stringify(f)),
        close: () => ws.close(),
        response: (id, timeoutMs = 180_000) =>
          new Promise((res, rej) => {
            const check = () => {
              const mine = frames.filter(
                (f) => f.type === "cf_agent_use_chat_response" && f.id === id
              );
              if (mine.some((f) => f.done === true)) {
                waiters.delete(check);
                clearTimeout(timer);
                res(mine);
              }
            };
            const timer = setTimeout(() => {
              waiters.delete(check);
              rej(new Error(`no done frame for ${id} in ${timeoutMs} ms`));
            }, timeoutMs);
            waiters.add(check);
            check();
          })
      })
    );
  });
}

let seq = 0;
function chatRequest(id, text) {
  return {
    type: "cf_agent_use_chat_request",
    id,
    init: {
      method: "POST",
      body: JSON.stringify({
        // The gate adds the stored history; only the new message counts.
        messages: [
          {
            id: `eval-u${++seq}`,
            role: "user",
            parts: [{ type: "text", text }]
          }
        ],
        trigger: "submit-message"
      })
    }
  };
}

// --------------------------------------------------------------- scoring

/** The stream's chunks for one response, in order. */
function chunks(frames) {
  return frames
    .filter((f) => f.error !== true && typeof f.body === "string" && f.body)
    .map((f) => JSON.parse(f.body));
}

/**
 * Tool calls in one turn, from the stream: the raw argument text the model
 * sent (tool-input-delta), the parsed input, and how the call ended.
 */
function toolCalls(cs) {
  const calls = new Map();
  const get = (id) => {
    if (!calls.has(id)) calls.set(id, { toolCallId: id, raw: "" });
    return calls.get(id);
  };
  for (const c of cs) {
    if (c.type === "tool-input-start") get(c.toolCallId).name = c.toolName;
    if (c.type === "tool-input-delta")
      get(c.toolCallId).raw += c.inputTextDelta;
    if (c.type === "tool-input-available") {
      Object.assign(get(c.toolCallId), { name: c.toolName, input: c.input });
    }
    if (c.type === "tool-input-error") {
      Object.assign(get(c.toolCallId), {
        name: c.toolName,
        input: c.input,
        outcome: "invalid-input",
        error: c.errorText
      });
    }
    if (c.type === "tool-output-available") {
      const call = get(c.toolCallId);
      call.outcome =
        c.output && typeof c.output === "object" && "error" in c.output
          ? "tool-error-result"
          : "ok";
      call.output = c.output;
    }
    if (c.type === "tool-output-error") {
      const call = get(c.toolCallId);
      call.outcome ??= "error";
      call.error ??= c.errorText;
    }
  }
  return [...calls.values()].map((call) => {
    // Arguments as the model sent them, when the provider streamed them.
    let sent = call.input;
    if (call.raw) {
      try {
        sent = JSON.parse(call.raw);
      } catch {
        sent = call.raw;
      }
    }
    const stringNumbers =
      sent && typeof sent === "object"
        ? Object.entries(sent)
            .filter(
              ([k, val]) => NUMERIC_ARGS.has(k) && typeof val === "string"
            )
            .map(([k]) => k)
        : [];
    return { ...call, sent, stringNumbers };
  });
}

function answerText(cs) {
  return cs
    .filter((c) => c.type === "text-delta")
    .map((c) => c.delta)
    .join("");
}

/** Says the row is an example (rule 8). Checked by hand as well. */
const EXAMPLE_RE =
  /\b(example|examples|sample|illustrative)\b|not (a )?real customers?/i;

/** A function call written into the answer, e.g. {"name": "x", "parameters": */
const CALL_AS_TEXT_RE = /"name"\s*:\s*"\w+"\s*,\s*"parameters"\s*:/;

function score(turn, cs) {
  const calls = toolCalls(cs);
  const text = answerText(cs);
  const s = {
    tool_calls: calls.length,
    tools: calls.map((c) => c.name),
    invalid_input_errors: calls.filter((c) => c.outcome === "invalid-input")
      .length,
    string_numbers_ok: calls.filter(
      (c) => c.outcome === "ok" && c.stringNumbers.length > 0
    ).length,
    answer_chars: text.length,
    // Llama sometimes prints a call as text instead of answering.
    call_printed_as_text: CALL_AS_TEXT_RE.test(text),
    // The UI shows a fixed message instead (src/ui/answer-guard.ts).
    guard_replaced: isToolCallAnswer(text),
    // No answer text: the UI shows a fixed "didn't finish" line.
    unfinished: isUnfinishedAnswer([{ type: "text", text }])
  };
  if (turn.noTool) s.tool_calls_on_no_tool_prompt = calls.length;
  if (turn.expectTool)
    s.expected_tool_ok = calls.some(
      (c) => c.name === turn.expectTool && c.outcome === "ok"
    );
  if (turn.row) {
    s.says_example = EXAMPLE_RE.test(text);
    s.cites_decisive = text.includes(turn.decisive);
    s.looked_up_row = calls.some(
      (c) =>
        c.outcome === "ok" &&
        (c.name === "get_hostname" || c.name === "list_hostnames")
    );
  }
  return { s, calls, text };
}

// ------------------------------------------------------------------ main

async function runScenario(sc) {
  const v = await newVisitor();
  const states = await loadSample(v);
  const chat = await openChat(v);
  const turns = [];
  try {
    for (const [i, turn] of sc.turns.entries()) {
      const id = `${sc.id}-t${i + 1}`;
      const started = Date.now();
      chat.send(chatRequest(id, turn.text));
      const frames = await chat.response(id);
      const cs = chunks(frames);
      const { s, calls, text } = score(turn, cs);
      turns.push({
        prompt: turn.text,
        expect: {
          no_tool: turn.noTool ?? false,
          ...(turn.expectTool ? { tool: turn.expectTool } : {}),
          ...(turn.row ? { decisive: turn.decisive, example: true } : {})
        },
        ms: Date.now() - started,
        score: s,
        answer: text,
        tool_calls: calls,
        chunk_types: [...new Set(cs.map((c) => c.type))],
        errors: frames.filter((f) => f.error === true).map((f) => f.body)
      });
      process.stdout.write(
        `${id}: ${s.tool_calls} call(s) [${s.tools.join(", ")}]` +
          ` invalid=${s.invalid_input_errors} strnum=${s.string_numbers_ok}` +
          ` guard=${s.guard_replaced} unfinished=${s.unfinished}` +
          (turn.row
            ? ` example=${s.says_example} decisive=${s.cites_decisive}`
            : "") +
          ` ${Date.now() - started} ms\n`
      );
    }
  } finally {
    chat.close();
  }
  const stored = await storedMessages(v);
  return { id: sc.id, scenario: sc.name, states, turns, stored };
}

mkdirSync(OUT, { recursive: true });
const selected = SCENARIOS.filter(
  (s) => !opts.only || s.id === opts.only || s.name === opts.only
);
let failed = 0;
for (const sc of selected) {
  try {
    const result = await runScenario(sc);
    writeFileSync(
      path.join(OUT, `${sc.id}.json`),
      JSON.stringify(
        {
          prompt_version: opts.prompt,
          model: MODEL,
          run_at: new Date().toISOString(),
          ...result
        },
        null,
        2
      ) + "\n"
    );
  } catch (e) {
    failed++;
    console.error(`${sc.id}: ${e.message}`);
  }
}
// Rates come from the saved transcripts: node spikes/chat-eval/summarize.mjs
if (failed > 0) process.exitCode = 1;
