import { describe, expect, it } from "vitest";
import {
  DEMO_GRACE_MS,
  GRACE_DAYS_ABANDONED,
  GRACE_DAYS_CAPTIVE,
  KEEP_DAYS,
  RELEASE_MAX_FAILED_ATTEMPTS
} from "../src/config/limits";
import {
  afterReleaseFailure,
  graceMs,
  isReleasable,
  keptUntil,
  releaseAfter
} from "../src/core/release";

// DESIGN §7 and §14: grace periods, the Keep review date, and the cap on
// failed release attempts.

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const SETTINGS = {
  graceDaysAbandoned: 7,
  graceDaysCaptive: 1,
  demoMode: false
};

describe("isReleasable (§7)", () => {
  it("suspect, abandoned and captive only", () => {
    expect(["suspect", "abandoned", "captive"].every(isReleasable)).toBe(true);
  });

  it("never drifted (§16.3), nor any other state", () => {
    for (const s of [
      "drifted",
      "healthy",
      "watching",
      "unknown",
      "approved",
      "releasing",
      "released",
      "kept",
      ""
    ])
      expect(isReleasable(s), s).toBe(false);
  });
});

describe("graceMs (§14)", () => {
  it("abandoned and suspect use the abandoned setting", () => {
    expect(graceMs(SETTINGS, "abandoned")).toBe(7 * DAY);
    expect(graceMs(SETTINGS, "suspect")).toBe(7 * DAY);
  });

  it("captive uses the captive setting", () => {
    expect(graceMs(SETTINGS, "captive")).toBe(1 * DAY);
  });

  it("follows the settings", () => {
    const s = { ...SETTINGS, graceDaysAbandoned: 30, graceDaysCaptive: 7 };
    expect(graceMs(s, "suspect")).toBe(30 * DAY);
    expect(graceMs(s, "captive")).toBe(7 * DAY);
  });

  it("demo mode: 60 seconds for every class", () => {
    const demo = { ...SETTINGS, demoMode: true };
    for (const c of ["suspect", "abandoned", "captive"] as const)
      expect(graceMs(demo, c)).toBe(DEMO_GRACE_MS);
    expect(DEMO_GRACE_MS).toBe(60_000);
  });
});

describe("only demo mode gives a grace under 1 day", () => {
  it("every valid non-demo setting and class: at least 1 day", () => {
    for (let a = GRACE_DAYS_ABANDONED.min; a <= GRACE_DAYS_ABANDONED.max; a++)
      for (let c = GRACE_DAYS_CAPTIVE.min; c <= GRACE_DAYS_CAPTIVE.max; c++)
        for (const cls of ["suspect", "abandoned", "captive"] as const) {
          const s = {
            graceDaysAbandoned: a,
            graceDaysCaptive: c,
            demoMode: false
          };
          expect(graceMs(s, cls)).toBeGreaterThanOrEqual(DAY);
          expect(releaseAfter(NOW, s, cls) - NOW).toBeGreaterThanOrEqual(DAY);
        }
  });

  it("the settings' minimums are 1 day, and the defaults 7 and 1", () => {
    expect(GRACE_DAYS_ABANDONED).toMatchObject({ min: 1, default: 7 });
    expect(GRACE_DAYS_CAPTIVE).toMatchObject({ min: 1, default: 1 });
  });
});

describe("releaseAfter", () => {
  it("is now plus the grace period", () => {
    expect(releaseAfter(NOW, SETTINGS, "captive")).toBe(NOW + DAY);
    expect(releaseAfter(NOW, { ...SETTINGS, demoMode: true }, "suspect")).toBe(
      NOW + 60_000
    );
  });
});

describe("keptUntil: Keep for 1 to 365 days", () => {
  it("the bounds are 1 and 365", () => {
    expect(KEEP_DAYS).toEqual({ min: 1, max: 365 });
  });

  it("accepts whole days in range", () => {
    expect(keptUntil(1, NOW)).toEqual({ ok: true, keptUntil: NOW + DAY });
    expect(keptUntil(365, NOW)).toEqual({
      ok: true,
      keptUntil: NOW + 365 * DAY
    });
  });

  it.each([0, -1, 366, 1.5, Number.NaN, Infinity])("refuses %s", (days) => {
    expect(keptUntil(days, NOW)).toMatchObject({ ok: false });
  });

  it.each(["7", null, undefined, true, {}])(
    "refuses a non-number: %s",
    (days) => {
      expect(keptUntil(days, NOW)).toMatchObject({ ok: false });
    }
  );
});

describe("afterReleaseFailure: the cap on failed attempts in a row", () => {
  it("the cap is 5", () => {
    expect(RELEASE_MAX_FAILED_ATTEMPTS).toBe(5);
  });

  it("retries after failures 1 to 4", () => {
    for (const n of [1, 2, 3, 4]) expect(afterReleaseFailure(n)).toBe("retry");
  });

  it("cancels the approval at the 5th failure in a row, and after", () => {
    expect(afterReleaseFailure(5)).toBe("cancel");
    expect(afterReleaseFailure(6)).toBe("cancel");
  });
});
