import { describe, expect, it } from "vitest";
import { CHAT_MODEL_NEURONS_PER_M } from "../src/config/limits";
import { neuronsFor } from "../src/core/neurons";

describe("neuronsFor", () => {
  it("uses the published rates for Llama 3.3 70B fp8-fast", () => {
    expect(CHAT_MODEL_NEURONS_PER_M).toEqual({
      input: 26_668,
      output: 204_805
    });
  });

  it("a million of each", () => {
    expect(neuronsFor(1_000_000, 0)).toBe(26_668);
    expect(neuronsFor(0, 1_000_000)).toBe(204_805);
  });

  it("a typical call: 4,000 in, 60 out", () => {
    expect(neuronsFor(4000, 60)).toBeCloseTo(106.672 + 12.2883, 3);
  });

  it("missing, negative or non-finite counts are 0", () => {
    expect(neuronsFor(undefined, undefined)).toBe(0);
    expect(neuronsFor(-5, Number.NaN)).toBe(0);
    expect(neuronsFor(Infinity, 10)).toBeCloseTo(10 * 0.204805, 6);
  });
});
