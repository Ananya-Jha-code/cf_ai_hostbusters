// Spike: can @cloudflare/vitest-plugin test SweepAgent-shaped code?
// An AIChatAgent with a @callable method, an AgentWorkflow whose step calls
// DoH, SQLite with a partial unique index, and schedule(). Local tests only;
// never deployed. See spikes/README.md, "Spike: Workers test pool".

import { callable, getAgentByName, routeAgentRequest } from "agents";
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { AIChatAgent } from "@cloudflare/ai-chat";

export interface SpikeEnv {
  SpikeAgent: DurableObjectNamespace<SpikeAgent>;
  CHECK_WORKFLOW: Workflow;
  AI?: Ai;
}
type Env = Cloudflare.Env & SpikeEnv;

export interface CheckParams {
  hostnameId: number;
  generation: number;
}

export class SpikeAgent extends AIChatAgent<Env> {
  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS hostnames (
      id INTEGER PRIMARY KEY, hostname TEXT NOT NULL, state TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0)`;
    this.sql`CREATE UNIQUE INDEX IF NOT EXISTS hostnames_live
      ON hostnames (hostname) WHERE state <> 'released'`;
    this.sql`CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY, hostname_id INTEGER NOT NULL,
      generation INTEGER NOT NULL, status INTEGER, answer_json TEXT,
      UNIQUE (hostname_id, generation))`;
    this.sql`CREATE TABLE IF NOT EXISTS log (what TEXT NOT NULL)`;
  }

  // Q1: the decorator transform must leave the class routable.
  @callable()
  async ping() {
    return { name: this.constructor.name, agent: this.name };
  }

  async addHostname(hostname: string) {
    this.sql`INSERT INTO hostnames (hostname, state) VALUES (${hostname}, 'unknown')`;
    return this.sql<{ id: number }>`SELECT last_insert_rowid() AS id`[0].id;
  }

  async requestCheck(hostnameId: number, generation: number) {
    const id = `${this.name}-${hostnameId}-g${generation}`;
    try {
      await this.runWorkflow<CheckParams>(
        "CHECK_WORKFLOW",
        { hostnameId, generation },
        { id }
      );
      return { ok: true as const, id };
    } catch (e) {
      return { ok: false as const, message: (e as Error).message };
    }
  }

  // Workflow callback. The UNIQUE (hostname_id, generation) makes a repeat a no-op.
  async recordCheck(
    hostnameId: number,
    generation: number,
    status: number,
    answer: unknown
  ) {
    const json = JSON.stringify(answer);
    const cursor = this.ctx.storage.sql.exec(
      `INSERT INTO checks (hostname_id, generation, status, answer_json)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
      hostnameId,
      generation,
      status,
      json
    );
    const returned = cursor.toArray().length;
    // rowsWritten is read after the cursor is drained.
    return { written: returned, rowsWritten: cursor.rowsWritten };
  }

  // Compare-and-set shape for the repository: which signal says "1 row changed"?
  async casUpdate(id: number, expectState: string, to: string) {
    const cursor = this.ctx.storage.sql.exec(
      "UPDATE hostnames SET state = ? WHERE id = ? AND state = ? RETURNING id",
      to,
      id,
      expectState
    );
    const returned = cursor.toArray().length;
    return { returned, rowsWritten: cursor.rowsWritten };
  }

  // Transaction semantics: a throw inside transactionSync rolls back.
  async insertTwiceInTransaction(hostname: string) {
    try {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "INSERT INTO log (what) VALUES (?)",
          "before-conflict"
        );
        this.ctx.storage.sql.exec(
          "INSERT INTO hostnames (hostname, state) VALUES (?, 'unknown')",
          hostname
        );
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async scheduleSoon() {
    await this.schedule(3600, "onTimer", { why: "reconcile" });
  }

  async onTimer(payload: { why: string }) {
    this.sql`INSERT INTO log (what) VALUES (${"fired:" + payload.why})`;
  }

  async dump() {
    return {
      checks: this.sql`SELECT * FROM checks ORDER BY id`,
      log: this.sql`SELECT what FROM log`,
      hostnames: this.sql`SELECT * FROM hostnames ORDER BY id`
    };
  }
}

export class SpikeWorkflow extends AgentWorkflow<
  SpikeAgent,
  CheckParams,
  unknown,
  Env
> {
  async run(event: AgentWorkflowEvent<CheckParams>, step: AgentWorkflowStep) {
    const { hostnameId, generation } = event.payload;
    // Q2: an outbound fetch from inside a step.
    const answer = await step.do("collect", async () => {
      const res = await fetch(
        "https://cloudflare-dns.com/dns-query?name=www.microsoft.com&type=A",
        { headers: { accept: "application/dns-json" } }
      );
      return (await res.json()) as { Status: number };
    });
    return step.do("record", async () => {
      // Copy out of the RPC result: it is Disposable, a step result must be plain.
      const r = await this.agent.recordCheck(
        hostnameId,
        generation,
        answer.Status,
        answer
      );
      return { written: r.written, rowsWritten: r.rowsWritten };
    });
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/ping") {
      const agent = await getAgentByName(env.SpikeAgent, "router");
      return Response.json(await agent.ping());
    }
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
