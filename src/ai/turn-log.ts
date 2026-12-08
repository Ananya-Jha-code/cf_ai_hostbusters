// One log line per chat turn (Workers Free plan budget, DESIGN §15): model
// calls, input and output tokens as the provider reported them, neurons
// charged, and the global budget used so far. Never message content. Pure.

export interface TurnUsage {
  calls: number;
  input: number;
  output: number;
  /** Calls that reported no input or no output tokens. */
  missingInput: number;
  missingOutput: number;
  neurons: number;
  /** The global budget after the last charge; null if it was not seen. */
  budgetUsed: number | null;
  budget: number | null;
}

export function newTurnUsage(): TurnUsage {
  return {
    calls: 0,
    input: 0,
    output: 0,
    missingInput: 0,
    missingOutput: 0,
    neurons: 0,
    budgetUsed: null,
    budget: null
  };
}

const reported = (n: number | undefined): n is number =>
  n !== undefined && Number.isFinite(n) && n >= 0;

/** Adds one model call: its reported usage and the neurons charged for it. */
export function addCall(
  t: TurnUsage,
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
  neurons: number
): void {
  t.calls += 1;
  if (reported(usage?.inputTokens)) t.input += usage.inputTokens;
  else t.missingInput += 1;
  if (reported(usage?.outputTokens)) t.output += usage.outputTokens;
  else t.missingOutput += 1;
  t.neurons += neurons;
}

function tokens(sum: number, missing: number, calls: number): string {
  if (calls > 0 && missing === calls) return "missing";
  return missing > 0 ? `${sum} (+${missing} missing)` : `${sum}`;
}

/** `outcome`: how the turn ended (finished, aborted, error, or a fixed reply's reason). */
export function formatTurnLog(t: TurnUsage, outcome: string): string {
  const budget =
    t.budgetUsed === null
      ? "unknown"
      : `${t.budgetUsed.toFixed(1)}/${t.budget ?? "?"}`;
  return [
    "chat turn:",
    `outcome=${outcome}`,
    `calls=${t.calls}`,
    `input=${tokens(t.input, t.missingInput, t.calls)}`,
    `output=${tokens(t.output, t.missingOutput, t.calls)}`,
    `neurons=${t.neurons.toFixed(1)}`,
    `budget_used=${budget}`
  ].join(" ");
}
