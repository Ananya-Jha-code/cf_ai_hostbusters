// The global daily neuron budget for chat (Workers Free plan: 10,000
// neurons a day for all Workers AI use, reset at 00:00 UTC). Pure; the
// NeuronBudget Durable Object stores { day, used } and calls these.
import {
  CHAT_DAILY_NEURON_BUDGET_DEFAULT,
  CHAT_DAILY_NEURON_BUDGET_MAX,
  CHAT_NEURONS_PER_CALL_FALLBACK
} from "../config/limits";
import { neuronsFor } from "./neurons";

const DAY_MS = 86_400_000;

/** The chat's answer, and the UI's note, once the budget is spent. */
export const BUDGET_REPLY =
  "Today's free AI budget is used up; it resets at 00:00 UTC. The table, sweeps and approvals still work.";

export interface StoredBudget {
  /** The UTC date the usage is for, YYYY-MM-DD. */
  day: string;
  used: number;
}

export interface BudgetStatus {
  used: number;
  budget: number;
  /** No new turn may start. */
  exhausted: boolean;
  /** The next 00:00 UTC, in epoch ms. */
  resetsAt: number;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now: number): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS;
}

/** Today's usage; anything stored for another day counts as nothing. */
export function budgetStatus(
  stored: StoredBudget | null,
  now: number,
  budget: number
): BudgetStatus {
  const used = stored !== null && stored.day === utcDay(now) ? stored.used : 0;
  return {
    used,
    budget,
    exhausted: used >= budget,
    resetsAt: nextUtcMidnight(now)
  };
}

/** Adds one model call's neurons to today's usage, starting a new day at 00:00 UTC. */
export function chargeBudget(
  stored: StoredBudget | null,
  neurons: number,
  now: number
): StoredBudget {
  const day = utcDay(now);
  const base = stored !== null && stored.day === day ? stored.used : 0;
  const add = Number.isFinite(neurons) && neurons > 0 ? neurons : 0;
  return { day, used: base + add };
}

/**
 * Neurons for one model call from the AI SDK's usage. A call that reports
 * no input tokens is charged CHAT_NEURONS_PER_CALL_FALLBACK: never free.
 */
export function stepNeurons(
  usage: { inputTokens?: number; outputTokens?: number } | undefined
): number {
  const input = usage?.inputTokens;
  if (input === undefined || !Number.isFinite(input) || input <= 0)
    return CHAT_NEURONS_PER_CALL_FALLBACK;
  return neuronsFor(input, usage?.outputTokens);
}

/** CHAT_DAILY_NEURON_BUDGET: a whole number, 0 to 10,000; otherwise the default. */
export function parseBudget(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim()))
    return CHAT_DAILY_NEURON_BUDGET_DEFAULT;
  const n = Number(raw.trim());
  return n <= CHAT_DAILY_NEURON_BUDGET_MAX
    ? n
    : CHAT_DAILY_NEURON_BUDGET_DEFAULT;
}
