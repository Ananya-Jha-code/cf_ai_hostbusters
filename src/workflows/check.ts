// CheckWorkflow (DESIGN §14): one short run per requested check. It only
// collects evidence; SweepAgent.recordCheck classifies and records it in
// one transaction against the row as stored then.
//
// Every step is safe to run twice:
//   load     read only (getInputs); a stale run exits here
//   collect  read only (DNS); its result is stored by step name, so a
//            replay reuses it rather than looking up again
//   record   the generation guard plus one check per generation: a second
//            call for the same generation returns "duplicate" and writes
//            nothing

import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { CollectResult } from "../dns/evidence";
import { createDohClient } from "../dns/client";
import { collectEvidence } from "../dns/evidence";
import type { SweepAgent } from "../server";

export interface CheckParams {
  hostnameId: number;
  generation: number;
  sweepId: number | null;
}

export type CheckRunOutput = {
  status: "skipped" | "recorded" | "stale" | "duplicate" | "no-settings";
};

export class CheckWorkflow extends AgentWorkflow<SweepAgent, CheckParams> {
  async run(
    event: AgentWorkflowEvent<CheckParams>,
    step: AgentWorkflowStep
  ): Promise<CheckRunOutput> {
    const { hostnameId, generation, sweepId } = event.payload;

    const inputs = await step.do("load", async () => {
      const r = await this.agent.getInputs(hostnameId, generation);
      return r === null ? null : { hostname: r.hostname };
    });
    if (inputs === null) return { status: "skipped" };

    // DNS failures come back as a dns_error result, not a throw, so a
    // retry here only covers unexpected errors.
    const collected = await step.do(
      "collect",
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" } },
      async (): Promise<{
        startedAt: number;
        finishedAt: number;
        collected: CollectResult;
      }> => {
        const startedAt = Date.now();
        const client = createDohClient({ fetch: (...args) => fetch(...args) });
        const result = await collectEvidence(inputs.hostname, {
          lookup: (name, type) => client.lookup(name, type)
        });
        return { startedAt, finishedAt: Date.now(), collected: result };
      }
    );

    return step.do("record", async () => {
      const r = await this.agent.recordCheck({
        hostnameId,
        generation,
        sweepId,
        startedAt: collected.startedAt,
        finishedAt: collected.finishedAt,
        collected: collected.collected
      });
      // Copy out: an RPC result is not a plain step result (spike finding 5).
      return { status: r.status };
    });
  }
}
