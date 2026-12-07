// Pure helpers for checks (DESIGN §14): CheckWorkflow instance ids, the
// DNS-error retry cadence, and which requested checks are stuck.
import { describe, expect, it } from "vitest";
import {
  checkInstanceId,
  dnsErrorRetryDelayMs,
  releaseInstanceId,
  selectStuckChecks
} from "../src/core/check-plan";

describe("checkInstanceId", () => {
  it("is visitor-hostname-generation", () => {
    expect(checkInstanceId("v0abc", 12, 3)).toBe("v0abc-12-g3");
  });

  // Workflows: at most 100 characters, matching ^[a-zA-Z0-9_][a-zA-Z0-9-_]*$.
  it.each([
    ["a leading dash", "-abc"],
    ["a dot", "v.abc"],
    ["a slash", "v/abc"],
    ["empty", ""],
    ["too long", `v${"a".repeat(100)}`]
  ])("refuses a visitor id with %s", (_label, visitor) => {
    expect(() => checkInstanceId(visitor, 1, 1)).toThrow();
  });

  it("refuses a result over 100 characters", () => {
    expect(() =>
      checkInstanceId(`v${"a".repeat(90)}`, 123456, 1234567)
    ).toThrow();
  });

  it.each([-1, 1.5, Number.NaN])("refuses hostname id %d", (id) => {
    expect(() => checkInstanceId("v0abc", id, 1)).toThrow();
  });
});

describe("releaseInstanceId", () => {
  it("is visitor-r<hostname>-g<generation>, apart from check ids", () => {
    expect(releaseInstanceId("v0abc", 12, 3)).toBe("v0abc-r12-g3");
    expect(releaseInstanceId("v0abc", 12, 3)).not.toBe(
      checkInstanceId("v0abc", 12, 3)
    );
  });

  it("follows the same Workflows rules", () => {
    expect(() => releaseInstanceId("-abc", 1, 1)).toThrow();
    expect(() => releaseInstanceId("v0abc", -1, 1)).toThrow();
    expect(() =>
      releaseInstanceId(`v${"a".repeat(90)}`, 123456, 1234567)
    ).toThrow();
  });
});

describe("dnsErrorRetryDelayMs", () => {
  it.each([
    [1, 60_000],
    [2, 300_000],
    [3, 900_000],
    [4, null],
    [10, null]
  ])("after %d consecutive errors -> %j", (n, expected) => {
    expect(dnsErrorRetryDelayMs(n)).toBe(expected);
  });

  it("no retry for zero errors", () => {
    expect(dnsErrorRetryDelayMs(0)).toBeNull();
  });
});

describe("selectStuckChecks", () => {
  const NOW = 10_000_000;
  const row = (
    over: Partial<Parameters<typeof selectStuckChecks>[0][number]>
  ) => ({
    id: 1,
    generation: 2,
    state: "healthy" as const,
    checkRequestedAt: NOW - 6 * 60_000,
    hasCheckForGeneration: false,
    ...over
  });

  it("a request over 5 minutes old with no check row is stuck", () => {
    expect(selectStuckChecks([row({})], NOW)).toEqual([
      { id: 1, generation: 2 }
    ]);
  });

  it.each([
    ["recorded", { hasCheckForGeneration: true }],
    ["exactly 5 minutes old", { checkRequestedAt: NOW - 5 * 60_000 }],
    ["recent", { checkRequestedAt: NOW - 60_000 }],
    ["never requested", { checkRequestedAt: null }],
    ["releasing", { state: "releasing" as const }],
    ["released", { state: "released" as const }]
  ])("not stuck: %s", (_label, over) => {
    expect(selectStuckChecks([row(over)], NOW)).toEqual([]);
  });
});
