// ReleaseWorkflow (DESIGN §14): one short run per release attempt. It
// collects the final evidence; the agent records it, decides, and makes
// every state change (src/agent/release.ts).
//
// Every step is safe to run twice:
//   prepare      a second call at the bumped generation returns the same
//                decision and writes nothing
//   final-check  read only (DNS, no cache); the result is stored by step
//                name, so a replay reuses it rather than looking up again
//   record-final one check per generation: a second call returns the
//                first call's outcome
//   release      the adapter returns already_gone for a hostname it has
//                already removed, which counts as success
//   verify       read only
//   record       compare-and-set on releasing; a second call finds the row
//                released and writes nothing
//   record-failure the same compare-and-set on releasing

import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { createDohClient } from "../dns/client";
import { collectEvidence, type CollectResult } from "../dns/evidence";
import type { SweepAgent } from "../server";

export interface ReleaseParams {
  hostnameId: number;
  /** The row's generation when this attempt started. */
  generation: number;
}

export type ReleaseRunOutput = {
  status: string;
};

/** §14: release and verify retry 3 times, with backoff from 5 s. */
const ADAPTER_RETRIES = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }
} as const;

export class ReleaseWorkflow extends AgentWorkflow<SweepAgent, ReleaseParams> {
  async run(
    event: AgentWorkflowEvent<ReleaseParams>,
    step: AgentWorkflowStep
  ): Promise<ReleaseRunOutput> {
    const { hostnameId } = event.payload;

    // Copy RPC results out: an RPC result is not a plain step result.
    const prepared = await step.do(
      "prepare",
      async (): Promise<
        | { status: "ready"; generation: number; hostname: string }
        | { status: "wait" | "skip" }
      > => {
        const r = await this.agent.prepareRelease(
          hostnameId,
          event.payload.generation
        );
        return r.status === "ready"
          ? { status: r.status, generation: r.generation, hostname: r.hostname }
          : { status: r.status };
      }
    );
    if (prepared.status !== "ready") return { status: prepared.status };
    const { generation, hostname } = prepared;

    // Guarantee 4: fresh evidence. The DoH client never caches and marks
    // every request no-store (§12).
    const collected = await step.do(
      "final-check",
      { retries: { limit: 1, delay: "5 seconds", backoff: "constant" } },
      async (): Promise<{
        startedAt: number;
        finishedAt: number;
        collected: CollectResult;
      }> => {
        const startedAt = Date.now();
        const client = createDohClient({ fetch: (...args) => fetch(...args) });
        const result = await collectEvidence(hostname, {
          lookup: (name, type) => client.lookup(name, type)
        });
        return { startedAt, finishedAt: Date.now(), collected: result };
      }
    );

    const final = await step.do("record-final", async () => {
      const r = await this.agent.recordFinalCheck({
        hostnameId,
        generation,
        ...collected
      });
      return { status: r.status };
    });
    if (final.status !== "releasing") return { status: final.status };

    let upstream: "released" | "already_gone";
    try {
      const released = await step.do("release", ADAPTER_RETRIES, async () =>
        this.agent.releaseUpstream(hostnameId, generation)
      );
      if (released === "stale") return { status: "stale" };
      upstream = released;
      const verified = await step.do("verify", ADAPTER_RETRIES, async () => {
        const gone = await this.agent.confirmGoneUpstream(
          hostnameId,
          generation
        );
        if (gone === null) return "stale" as const;
        // Throw so the step retries; after the last retry, a failure.
        if (!gone) throw new Error("the inventory still lists the hostname");
        return "gone" as const;
      });
      if (verified === "stale") return { status: "stale" };
    } catch {
      const failed = await step.do("record-failure", async () => {
        const r = await this.agent.recordReleaseFailure(hostnameId, generation);
        return { status: r.status };
      });
      return { status: `failed-${failed.status}` };
    }

    return step.do("record", async () => {
      const r = await this.agent.recordRelease(
        hostnameId,
        generation,
        upstream
      );
      return { status: r.status };
    });
  }
}
