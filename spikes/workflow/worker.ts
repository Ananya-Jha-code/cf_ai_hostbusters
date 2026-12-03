// Spike C (docs/DESIGN.md §9, §14, §18): AgentWorkflow RPC callback,
// caller-chosen instance ids, and schedule() across a restart.
// Standalone Worker, local only. Not part of the app and never deployed.
// Run: npx wrangler dev -c spikes/workflow/wrangler.jsonc --port 8798

import { Agent, getAgentByName } from "agents";
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";

interface SpikeBindings {
  SpikeAgent: DurableObjectNamespace<SpikeAgent>;
  SPIKE_WORKFLOW: Workflow;
}
// AgentWorkflow constrains Env to Cloudflare.Env, which is the main app's
// generated env. This spike has none of those bindings; the intersection is
// for the type checker only.
type SpikeEnv = Cloudflare.Env & SpikeBindings;

function describeError(e: unknown) {
  if (e instanceof Error) {
    return { ctor: e.constructor.name, name: e.name, message: e.message };
  }
  return { ctor: typeof e, name: null, message: String(e) };
}

export class SpikeAgent extends Agent<SpikeEnv> {
  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS spike_log (
      at TEXT NOT NULL, what TEXT NOT NULL, agent TEXT NOT NULL, detail TEXT)`;
  }

  private log(what: string, detail: string | null = null) {
    const at = new Date().toISOString();
    this.sql`INSERT INTO spike_log (at, what, agent, detail)
      VALUES (${at}, ${what}, ${this.name}, ${detail})`;
  }

  // Q1: RPC target called by the workflow over this.agent.
  async markDone(workflowId: string) {
    this.log("done", workflowId);
    return { agent: this.name };
  }

  async start(id?: string) {
    try {
      const workflowId = await this.runWorkflow(
        "SPIKE_WORKFLOW",
        {},
        id ? { id } : undefined
      );
      return { ok: true, workflowId };
    } catch (e) {
      return { ok: false, error: describeError(e) };
    }
  }

  // Q3
  async scheduleIn(seconds: number) {
    const s = await this.schedule(seconds, "onScheduled", { seconds });
    this.log("scheduled", JSON.stringify({ id: s.id, time: s.time }));
    return s;
  }

  async onScheduled(payload: { seconds: number }) {
    this.log("fired", JSON.stringify(payload));
  }

  async dump() {
    return {
      agent: this.name,
      spike_log: this.sql`SELECT * FROM spike_log ORDER BY at`,
      workflows: this.sql`SELECT workflow_id, workflow_name, status, error_name,
        error_message FROM cf_agents_workflows ORDER BY created_at`,
      schedules: this.getSchedules()
    };
  }
}

export class SpikeWorkflow extends AgentWorkflow<
  SpikeAgent,
  Record<string, never>,
  unknown,
  SpikeEnv
> {
  async run(
    _event: AgentWorkflowEvent<Record<string, never>>,
    step: AgentWorkflowStep
  ) {
    await step.sleep("wait", "10 seconds");
    return step.do("callback", async () => {
      const { agent } = await this.agent.markDone(this.workflowId);
      return { agent };
    });
  }
}

export default {
  async fetch(request: Request, env: SpikeEnv): Promise<Response> {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/agent\/([a-z0-9-]{1,32})\/(\w+)$/);
    if (!m) return Response.json({ error: "not found" }, { status: 404 });
    const [, name, action] = m;
    const agent = await getAgentByName(env.SpikeAgent, name);
    switch (action) {
      case "start":
        return Response.json(
          await agent.start(url.searchParams.get("id") ?? undefined)
        );
      case "schedule":
        return Response.json(
          await agent.scheduleIn(Number(url.searchParams.get("s") ?? 60))
        );
      case "status": {
        const id = url.searchParams.get("id") ?? "";
        try {
          const inst = await env.SPIKE_WORKFLOW.get(id);
          return Response.json(await inst.status());
        } catch (e) {
          return Response.json({ error: describeError(e) });
        }
      }
      case "dump":
        return Response.json(await agent.dump());
      default:
        return Response.json({ error: "unknown action" }, { status: 404 });
    }
  }
};
