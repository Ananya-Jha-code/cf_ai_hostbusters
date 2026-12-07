// What a chat turn sends to the model, measured (Workers Free plan: 10,000
// neurons a day). One chat over the six sample rows with realistic DNS
// evidence, five typical turns in a row so history builds up, a scripted
// model in place of Llama 3.3. Every model call's prompt is captured and
// measured in characters: the system prompt, the tool definitions, and
// the messages (history, the new question, tool calls and results).
// Tokens are estimated at 4 characters each (as §15's budget does); the
// model's chat template and Workers AI's tool formatting add a little
// more, so these are estimates. Answers have the lengths Llama 3.3 gave
// in the step 15 eval (median 169 characters, longest 261).
//
// The table is printed; the assertions are the per-turn budgets (F2).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { recordCheck } from "../../src/agent/checks";
import { storageDb, type Db } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import { getLiveHostname, putSettings } from "../../src/agent/repo";
import {
  CHAT_MAX_OUTPUT_TOKENS,
  CHAT_MAX_STEPS
} from "../../src/config/limits";
import { neuronsFor } from "../../src/core/neurons";
import type { DnsEvidence } from "../../src/core/routes";
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../../src/seed/sample";
import type { SweepAgent } from "../../src/server";
import { scriptedModel, type ScriptStep } from "../helpers/mock-model";
import {
  chatRequest,
  openChat,
  userMessage,
  type ChatClient
} from "./chat-client";

let client: ChatClient | null = null;
afterEach(() => {
  client?.close();
  client = null;
});

const NS = (d: string) => [1, 2, 3, 4].map((i) => `ns${i}.${d}`);
const EVIDENCE: Record<string, { dns: DnsEvidence; ns: string[] }> = {
  "www.microsoft.com": {
    dns: {
      kind: "resolved",
      cnameChain: [
        "www.microsoft.com-c-3.edgekey.net",
        "www.microsoft.com-c-3.edgekey.net.globalredir.akadns.net",
        "e13678.dscb.akamaiedge.net"
      ],
      addresses: ["23.45.137.206", "2a02:26f0:fd00:1a9::356e"]
    },
    ns: NS("msft.net")
  },
  "github.com": {
    dns: { kind: "resolved", cnameChain: [], addresses: ["140.82.112.3"] },
    ns: NS("github.com")
  },
  "cloudflare.com": {
    dns: {
      kind: "resolved",
      cnameChain: [],
      addresses: [
        "104.16.132.229",
        "104.16.133.229",
        "2606:4700::6810:84e5",
        "2606:4700::6810:85e5"
      ]
    },
    ns: NS("cloudflare.com")
  },
  "hostbusters-gone-7q2x9.com": { dns: { kind: "nxdomain" }, ns: [] },
  "hostbusters-watch-3k8p1.com": { dns: { kind: "nxdomain" }, ns: [] },
  "dns.google": {
    dns: {
      kind: "resolved",
      cnameChain: [],
      addresses: [
        "8.8.8.8",
        "8.8.4.4",
        "2001:4860:4860::8888",
        "2001:4860:4860::8844"
      ]
    },
    ns: NS("zdns.google")
  }
};

function seedSample(db: Db): void {
  const now = Date.now();
  putSettings(
    db,
    {
      saasTarget: SAMPLE_SETTINGS.saas_target,
      apexIps: [...SAMPLE_SETTINGS.apex_ips],
      graceDaysAbandoned: SAMPLE_SETTINGS.grace_days_abandoned,
      graceDaysCaptive: SAMPLE_SETTINGS.grace_days_captive,
      demoMode: SAMPLE_SETTINGS.demo_mode,
      inventorySource: "manual"
    },
    null,
    now
  );
  const r = importHostnames(
    db,
    SAMPLE_ROWS.map((s) => ({
      hostname: s.hostname,
      customer_status: s.customer_status,
      customer_ref: s.customer_ref
    })),
    "user",
    now
  );
  if (!r.ok) throw new Error("seed import failed");
  for (const s of SAMPLE_ROWS) {
    const row = getLiveHostname(db, s.hostname)!;
    const e = EVIDENCE[s.hostname];
    recordCheck(
      db,
      {
        hostnameId: row.id,
        generation: row.generation,
        sweepId: null,
        startedAt: now,
        finishedAt: now,
        collected: {
          kind: "evidence",
          dns: e.dns,
          ns: { domain: s.hostname, nameservers: e.ns },
          lookups: []
        }
      },
      now
    );
  }
}

/** An answer of about `n` characters, like Llama's. */
const answer = (n: number) =>
  "The decisive finding is APEX_IPS_MATCH: the address is in your apex range. "
    .repeat(Math.ceil(n / 76))
    .slice(0, n);

type Turn = { question: string; steps: ScriptStep[] };

/** Typical turns, as in the step 15 eval and the demo. */
const TURNS: Turn[] = [
  { question: "Introduce yourself", steps: [{ text: answer(170) }] },
  {
    question: "Why is dns.google captive?",
    steps: [
      { tool: "get_hostname", input: { hostname: "dns.google" } },
      { text: answer(220) }
    ]
  },
  {
    question: "List the hostnames.",
    steps: [{ tool: "list_hostnames", input: {} }, { text: answer(200) }]
  },
  {
    question: "Which hostnames should we release, and why?",
    steps: [
      { tool: "list_hostnames", input: {} },
      { tool: "get_hostname", input: { hostname: "dns.google" } },
      {
        tool: "get_hostname",
        input: { hostname: "hostbusters-gone-7q2x9.com" }
      },
      { text: answer(260) }
    ]
  },
  {
    question: "What does APEX_IPS_MATCH mean?",
    steps: [
      { tool: "explain_finding", input: { code: "APEX_IPS_MATCH" } },
      { text: answer(170) }
    ]
  }
];

type CallOptions = ReturnType<typeof scriptedModel>["doStreamCalls"][number];

/** One model call's input, in characters, by part. */
function measure(call: CallOptions) {
  let system = 0;
  let history = 0;
  let toolResults = 0;
  for (const m of call.prompt) {
    const n = JSON.stringify(m.content).length;
    if (m.role === "system") system += n;
    else if (m.role === "tool") toolResults += n;
    else history += n;
  }
  const tools = JSON.stringify(call.tools ?? []).length;
  return { system, tools, history, toolResults };
}

/** Output of a scripted step, in characters (a tool call is its JSON). */
const outputChars = (s: ScriptStep) =>
  "text" in s ? s.text.length : JSON.stringify(s).length;

const tokens = (chars: number) => Math.ceil(chars / 4);

describe("what a chat turn costs (Workers Free plan)", () => {
  it("measures five typical turns in one chat", async () => {
    client = await openChat();
    const stub = env.SweepAgent.get(
      env.SweepAgent.idFromName(client.visitorId)
    );
    await runInDurableObject(stub, (_a: SweepAgent, state) =>
      seedSample(storageDb(state.storage))
    );
    const model = scriptedModel(TURNS.flatMap((t) => t.steps));
    await client.useModel(model);

    const rows: string[] = [];
    let call = 0;
    let total = 0;
    for (const [i, turn] of TURNS.entries()) {
      client.send(
        chatRequest(`r${i}`, [
          ...(await client.storedMessages()),
          userMessage(turn.question)
        ])
      );
      await client.response(`r${i}`);
      const calls = model.doStreamCalls.slice(call, call + turn.steps.length);
      expect(calls).toHaveLength(turn.steps.length);
      call += turn.steps.length;

      const parts = calls.map(measure);
      const sum = (k: keyof (typeof parts)[number]) =>
        parts.reduce((n, p) => n + p[k], 0);
      const input = tokens(
        sum("system") + sum("tools") + sum("history") + sum("toolResults")
      );
      const output = tokens(turn.steps.reduce((n, s) => n + outputChars(s), 0));
      const neurons = neuronsFor(input, output);
      total += neurons;
      rows.push(
        `| ${turn.question} | ${calls.length} | ${tokens(parts[0].system)} | ${tokens(parts[0].tools)} | ${tokens(sum("history"))} | ${tokens(sum("toolResults"))} | ${input} | ${output} | ${neurons.toFixed(0)} |`
      );
    }
    console.log(
      [
        "",
        "| Turn | Model calls | System (tokens, per call) | Tools (per call) | Messages (all calls) | Tool results (all calls) | Input tokens | Output tokens | Neurons |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
        `Total for the five turns: ${total.toFixed(0)} neurons; mean ${(total / TURNS.length).toFixed(0)} a turn.`
      ].join("\n")
    );
    expect(total).toBeGreaterThan(0);
    // F2: every call is capped; no typical turn needs more calls than allowed.
    for (const c of model.doStreamCalls)
      expect(c.maxOutputTokens).toBe(CHAT_MAX_OUTPUT_TOKENS);
  });

  it("measures a heavy turn: long history, many rows, a model that keeps calling tools", async () => {
    client = await openChat();
    const stub = env.SweepAgent.get(
      env.SweepAgent.idFromName(client.visitorId)
    );
    await runInDurableObject(stub, (_a: SweepAgent, state) => {
      const db = storageDb(state.storage);
      seedSample(db);
      const r = importHostnames(
        db,
        Array.from({ length: 60 }, (_, i) => ({
          hostname: `shop-${i}.customer-${i}.example-saas-customer.com`,
          customer_status: "churned"
        })),
        "user",
        Date.now()
      );
      if (!r.ok) throw new Error("seed import failed");
    });
    // Six earlier turns with long answers (each over the output cap).
    const earlier: ScriptStep[] = Array.from({ length: 6 }, () => ({
      text: answer(2400)
    }));
    // Then a turn where the model keeps calling tools, each different.
    const heavy: ScriptStep[] = [
      { tool: "list_hostnames", input: {} },
      { tool: "list_hostnames", input: { state: "unknown" } },
      { tool: "get_hostname", input: { hostname: "dns.google" } },
      { tool: "get_hostname", input: { hostname: "www.microsoft.com" } },
      { text: answer(2400) }
    ];
    const model = scriptedModel([...earlier, ...heavy]);
    await client.useModel(model);
    for (let i = 0; i < 6; i++) {
      client.send(
        chatRequest(`e${i}`, [
          ...(await client.storedMessages()),
          userMessage(`Earlier question ${i}: tell me about the sweep.`)
        ])
      );
      await client.response(`e${i}`);
    }
    const first = model.doStreamCalls.length;
    client.send(
      chatRequest("h", [
        ...(await client.storedMessages()),
        userMessage("Which hostnames should we release, and why?")
      ])
    );
    await client.response("h");
    const calls = model.doStreamCalls.slice(first);
    expect(calls.length).toBeLessThanOrEqual(CHAT_MAX_STEPS);

    let input = 0;
    let output = 0;
    for (const [i, c] of calls.entries()) {
      const p = measure(c);
      input += tokens(p.system + p.tools + p.history + p.toolResults);
      // What the model could emit at this step, capped as Workers AI would.
      output += Math.min(tokens(outputChars(heavy[i])), CHAT_MAX_OUTPUT_TOKENS);
    }
    console.log(
      `Heavy turn: ${calls.length} model calls, ${input} input tokens, ${output} output tokens, ${neuronsFor(input, output).toFixed(0)} neurons.`
    );
    expect(input).toBeGreaterThan(0);
  });
});
