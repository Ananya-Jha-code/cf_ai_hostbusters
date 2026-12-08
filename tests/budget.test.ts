// The global daily neuron budget (Workers Free plan): days are UTC and
// reset at 00:00 UTC; a turn may start while used < budget. Pure.
import { describe, expect, it } from "vitest";
import {
  CHAT_DAILY_NEURON_BUDGET_DEFAULT,
  CHAT_NEURONS_PER_CALL_FALLBACK
} from "../src/config/limits";
import {
  budgetStatus,
  chargeBudget,
  parseBudget,
  stepNeurons,
  utcDay
} from "../src/core/budget";

const T = Date.UTC(2026, 11, 6, 23, 59, 59);
const NEXT = Date.UTC(2026, 11, 7, 0, 0, 0);

describe("utcDay", () => {
  it("is the UTC date", () => {
    expect(utcDay(T)).toBe("2026-12-06");
    expect(utcDay(NEXT)).toBe("2026-12-07");
  });
});

describe("budgetStatus", () => {
  it("nothing stored: nothing used, resets at the next 00:00 UTC", () => {
    expect(budgetStatus(null, T, 8000)).toEqual({
      used: 0,
      budget: 8000,
      exhausted: false,
      resetsAt: NEXT
    });
  });

  it("today's usage counts; at the budget it is exhausted", () => {
    expect(
      budgetStatus({ day: "2026-12-06", used: 7999.5 }, T, 8000)
    ).toMatchObject({ used: 7999.5, exhausted: false });
    expect(
      budgetStatus({ day: "2026-12-06", used: 8000 }, T, 8000)
    ).toMatchObject({ exhausted: true });
  });

  it("a stored day that is not today counts as nothing used", () => {
    expect(
      budgetStatus({ day: "2026-12-06", used: 9000 }, NEXT, 8000)
    ).toMatchObject({ used: 0, exhausted: false });
  });
});

describe("chargeBudget", () => {
  it("adds to today's usage", () => {
    expect(chargeBudget({ day: "2026-12-06", used: 100 }, 30.5, T)).toEqual({
      day: "2026-12-06",
      used: 130.5
    });
  });

  it("starts a new day at 00:00 UTC", () => {
    expect(chargeBudget({ day: "2026-12-06", used: 7000 }, 40, NEXT)).toEqual({
      day: "2026-12-07",
      used: 40
    });
    expect(chargeBudget(null, 40, T)).toEqual({ day: "2026-12-06", used: 40 });
  });

  it("ignores negative or non-finite charges", () => {
    expect(chargeBudget({ day: "2026-12-06", used: 5 }, -3, T).used).toBe(5);
    expect(
      chargeBudget({ day: "2026-12-06", used: 5 }, Number.NaN, T).used
    ).toBe(5);
  });
});

describe("stepNeurons: one model call", () => {
  it("from the usage the provider reports", () => {
    expect(stepNeurons({ inputTokens: 1000, outputTokens: 50 })).toBeCloseTo(
      26.668 + 10.24025,
      6
    );
  });

  it("no usage reported: a conservative estimate, never free", () => {
    expect(
      stepNeurons({ inputTokens: undefined, outputTokens: undefined })
    ).toBe(CHAT_NEURONS_PER_CALL_FALLBACK);
    expect(stepNeurons({ inputTokens: 0, outputTokens: 0 })).toBe(
      CHAT_NEURONS_PER_CALL_FALLBACK
    );
    expect(stepNeurons(undefined)).toBe(CHAT_NEURONS_PER_CALL_FALLBACK);
  });
});

describe("parseBudget: CHAT_DAILY_NEURON_BUDGET", () => {
  it("defaults to 8,000", () => {
    expect(CHAT_DAILY_NEURON_BUDGET_DEFAULT).toBe(8000);
    expect(parseBudget(undefined)).toBe(8000);
  });

  it.each([
    ["5000", 5000],
    ["0", 0],
    ["10000", 10000]
  ])("%s is %d", (raw, n) => {
    expect(parseBudget(raw)).toBe(n);
  });

  it.each(["", "abc", "-1", "1.5", "10001", "8e3"])(
    "%s falls back to the default",
    (raw) => {
      expect(parseBudget(raw)).toBe(8000);
    }
  );
});
