// The agent state pushed to the UI over the WebSocket (DESIGN §11): row
// counts by state, the latest sweep's progress, and a change counter the
// UI watches to refetch the table. Pure.
import { describe, expect, it } from "vitest";
import { buildAgentState, INITIAL_AGENT_STATE } from "../src/agent/state";
import type { SweepView } from "../src/agent/sweeps";
import { StateSchema } from "../src/core/schemas";

const zeros = Object.fromEntries(StateSchema.options.map((s) => [s, 0]));

const sweep: SweepView = {
  id: 2,
  startedAt: 1000,
  finishedAt: null,
  requestedBy: "user",
  total: 4,
  checked: 1,
  inFlight: 2,
  pending: 1,
  byClass: { healthy: 1 } as SweepView["byClass"],
  haltedReason: null,
  flipped: 0,
  acknowledgedAt: null,
  etagSeq: 0
};

describe("buildAgentState", () => {
  it("the initial state is empty, at change 0", () => {
    expect(INITIAL_AGENT_STATE).toEqual({
      change: 0,
      total: 0,
      counts: zeros,
      sweep: null,
      chat_budget: null
    });
  });

  it("every state has a count, the total, and the change moves on", () => {
    const s = buildAgentState(
      [
        { state: "abandoned", n: 2 },
        { state: "healthy", n: 3 }
      ],
      null,
      7
    );
    expect(s).toEqual({
      change: 8,
      total: 5,
      counts: { ...zeros, abandoned: 2, healthy: 3 },
      sweep: null,
      chat_budget: null
    });
  });

  it("carries the chat budget the agent last saw", () => {
    const b = { exhausted: true, resets_at: 86_400_000 };
    expect(buildAgentState([], null, 0, b).chat_budget).toEqual(b);
  });

  it("the latest sweep with its status", () => {
    expect(buildAgentState([], sweep, 0).sweep).toEqual({
      id: 2,
      status: "running",
      started_at: 1000,
      finished_at: null,
      total: 4,
      checked: 1,
      in_flight: 2,
      pending: 1,
      by_class: { healthy: 1 },
      halted_reason: null,
      flipped: 0
    });
    expect(
      buildAgentState([], { ...sweep, finishedAt: 2000 }, 0).sweep?.status
    ).toBe("finished");
    expect(
      buildAgentState([], { ...sweep, haltedReason: "circuit-breaker" }, 0)
        .sweep?.status
    ).toBe("halted");
    // Acknowledged (§14): no longer halted.
    expect(
      buildAgentState(
        [],
        {
          ...sweep,
          finishedAt: 2000,
          haltedReason: "circuit-breaker",
          acknowledgedAt: 3000
        },
        0
      ).sweep?.status
    ).toBe("finished");
  });

  it("an unknown state in the counts is refused, not shown", () => {
    expect(() =>
      buildAgentState([{ state: "deleted", n: 1 }], null, 0)
    ).toThrow();
  });
});
