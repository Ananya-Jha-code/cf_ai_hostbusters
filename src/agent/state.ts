// DESIGN §11: the agent's state, written only by the server and pushed to
// every connected browser by the agents SDK's state sync. It carries what
// the page shows without asking: row counts by state, the latest sweep's
// progress, and `change`, which moves on every write the table shows so
// the UI knows to refetch rows over REST. Pure.
import type { State } from "../core/transition";
import { StateSchema } from "../core/schemas";
import type { SweepView } from "./sweeps";

export interface AgentSweep {
  id: number;
  status: "running" | "finished" | "halted";
  started_at: number;
  finished_at: number | null;
  total: number;
  checked: number;
  in_flight: number;
  pending: number;
  by_class: SweepView["byClass"];
  halted_reason: string | null;
  /** §14: rows whose routing went from yes to no in this sweep. */
  flipped: number;
}

/** The global chat budget as last seen (Workers Free plan), for the UI's note. */
export interface AgentChatBudget {
  exhausted: boolean;
  resets_at: number;
}

export interface AgentState {
  change: number;
  chat_budget: AgentChatBudget | null;
  /** Rows in each state, released included. */
  counts: Record<State, number>;
  total: number;
  sweep: AgentSweep | null;
}

function zeroCounts(): Record<State, number> {
  return Object.fromEntries(StateSchema.options.map((s) => [s, 0])) as Record<
    State,
    number
  >;
}

export const INITIAL_AGENT_STATE: AgentState = {
  change: 0,
  total: 0,
  counts: zeroCounts(),
  sweep: null,
  chat_budget: null
};

export function buildAgentState(
  rows: readonly { state: string; n: number }[],
  sweep: SweepView | null,
  previousChange: number,
  chatBudget: AgentChatBudget | null = null
): AgentState {
  const counts = zeroCounts();
  let total = 0;
  for (const r of rows) {
    counts[StateSchema.parse(r.state)] = r.n;
    total += r.n;
  }
  return {
    change: previousChange + 1,
    chat_budget: chatBudget,
    total,
    counts,
    sweep:
      sweep === null
        ? null
        : {
            id: sweep.id,
            // Halted until acknowledged (§14); then it reads as finished.
            status:
              sweep.haltedReason !== null && sweep.acknowledgedAt === null
                ? "halted"
                : sweep.finishedAt === null
                  ? "running"
                  : "finished",
            started_at: sweep.startedAt,
            finished_at: sweep.finishedAt,
            total: sweep.total,
            checked: sweep.checked,
            in_flight: sweep.inFlight,
            pending: sweep.pending,
            by_class: sweep.byClass,
            halted_reason: sweep.haltedReason,
            flipped: sweep.flipped
          }
  };
}
