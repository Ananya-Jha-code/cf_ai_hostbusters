import { describe, expect, it } from "vitest";
import { addCall, formatTurnLog, newTurnUsage } from "../src/ai/turn-log";

describe("the per-turn log line", () => {
  it("sums reported tokens and neurons over the turn's calls", () => {
    const t = newTurnUsage();
    addCall(t, { inputTokens: 1650, outputTokens: 20 }, 48.1);
    addCall(t, { inputTokens: 2100, outputTokens: 55 }, 67.3);
    t.budgetUsed = 812.44;
    t.budget = 8000;
    expect(formatTurnLog(t, "finished")).toBe(
      "chat turn: outcome=finished calls=2 input=3750 output=75 neurons=115.4 budget_used=812.4/8000"
    );
  });

  it("says missing when no call reported tokens", () => {
    const t = newTurnUsage();
    addCall(t, { inputTokens: undefined, outputTokens: undefined }, 100);
    addCall(t, undefined, 100);
    expect(formatTurnLog(t, "finished")).toMatch(
      /calls=2 input=missing output=missing neurons=200\.0/
    );
  });

  it("counts the calls that did not report, when some did", () => {
    const t = newTurnUsage();
    addCall(t, { inputTokens: 1000, outputTokens: 10 }, 29);
    addCall(t, { inputTokens: undefined, outputTokens: 12 }, 100);
    expect(formatTurnLog(t, "finished")).toMatch(
      /input=1000 \(\+1 missing\) output=22 /
    );
  });

  it("a turn with no model call, and a budget not seen", () => {
    expect(formatTurnLog(newTurnUsage(), "budget-spent")).toBe(
      "chat turn: outcome=budget-spent calls=0 input=0 output=0 neurons=0.0 budget_used=unknown"
    );
  });

  it("holds no message content: only these fields", () => {
    const t = newTurnUsage();
    addCall(t, { inputTokens: 1, outputTokens: 1 }, 1);
    expect(
      formatTurnLog(t, "finished")
        .split(" ")
        .map((p) => p.split("=")[0])
    ).toEqual([
      "chat",
      "turn:",
      "outcome",
      "calls",
      "input",
      "output",
      "neurons",
      "budget_used"
    ]);
  });
});
