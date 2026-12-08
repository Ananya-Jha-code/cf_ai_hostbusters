import { describe, expect, it } from "vitest";
import {
  CIRCUIT_BREAKER_MIN_ROWS,
  CIRCUIT_BREAKER_RATIO
} from "../src/config/limits";
import { breakerTripped, routingFlipped } from "../src/core/breaker";
import type { RoutesToUs } from "../src/core/classify";

// DESIGN §14, circuit breaker: a sweep halts when at least 5 rows and at
// least 30% of its rows went from routing to us (yes) to not (no).

describe("routingFlipped", () => {
  it("counts only yes -> no", () => {
    expect(routingFlipped("yes", "no")).toBe(true);
  });

  const others: [RoutesToUs | null, RoutesToUs | null][] = [
    // A row with no earlier check does not count.
    [null, "no"],
    [null, "yes"],
    ["yes", "yes"],
    ["yes", "cannot_tell"],
    ["no", "no"],
    ["no", "yes"],
    ["cannot_tell", "no"],
    ["cannot_tell", "yes"],
    // A DNS error keeps the previous answer, so it is never a flip.
    ["yes", null]
  ];
  it.each(others)("%s -> %s does not count", (before, after) => {
    expect(routingFlipped(before, after)).toBe(false);
  });
});

describe("breakerTripped", () => {
  it("the limits", () => {
    expect(CIRCUIT_BREAKER_MIN_ROWS).toBe(5);
    expect(CIRCUIT_BREAKER_RATIO).toBe(0.3);
  });

  it("trips at 5 rows and 30% of the sweep", () => {
    expect(breakerTripped(5, 10)).toBe(true);
    expect(breakerTripped(6, 20)).toBe(true); // exactly 30%
    expect(breakerTripped(200, 200)).toBe(true);
  });

  it("not under 5 rows, whatever the share (the 6-row sample)", () => {
    expect(breakerTripped(2, 6)).toBe(false);
    expect(breakerTripped(4, 4)).toBe(false);
  });

  it("not under 30%", () => {
    expect(breakerTripped(5, 17)).toBe(false); // 29.4%
    expect(breakerTripped(59, 200)).toBe(false);
    expect(breakerTripped(60, 200)).toBe(true);
  });

  it("an empty sweep never trips", () => {
    expect(breakerTripped(0, 0)).toBe(false);
  });
});
