// The global daily neuron budget (Workers Free plan: 10,000 neurons a day
// for all Workers AI use, reset at 00:00 UTC). One instance, addressed by
// name, adds up the neurons of every model call from every visitor's
// agent. A Durable Object, so its count is exact, unlike the approximate
// Rate Limiting binding. The rules are in src/core/budget.ts.
import { DurableObject } from "cloudflare:workers";
import {
  budgetStatus,
  chargeBudget,
  parseBudget,
  type BudgetStatus,
  type StoredBudget
} from "../core/budget";

/** The production instance's name; tests use their own. */
export const NEURON_BUDGET_NAME = "global";

const KEY = "budget";

export class NeuronBudget extends DurableObject<Env> {
  private get budget(): number {
    return parseBudget(this.env.CHAT_DAILY_NEURON_BUDGET);
  }

  async status(now: number): Promise<BudgetStatus> {
    const stored = (await this.ctx.storage.get<StoredBudget>(KEY)) ?? null;
    return budgetStatus(stored, now, this.budget);
  }

  /** Adds one model call's neurons; returns the status after it. */
  async charge(neurons: number, now: number): Promise<BudgetStatus> {
    const stored = (await this.ctx.storage.get<StoredBudget>(KEY)) ?? null;
    const next = chargeBudget(stored, neurons, now);
    await this.ctx.storage.put(KEY, next);
    return budgetStatus(next, now, this.budget);
  }
}
