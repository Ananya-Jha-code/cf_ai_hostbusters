import { describe, expect, it } from "vitest";
import {
  classify,
  type CustomerStatus,
  type RoutesToUs
} from "../src/core/classify";

// DESIGN §6. Times are epoch milliseconds.
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const DAYS_AGO = (d: number) => NOW - d * DAY;

describe("classify: one case per row of the §6 table", () => {
  it("active + yes -> healthy", () => {
    expect(classify("active", "yes", null, NOW)).toBe("healthy");
  });

  it("active + no -> drifted", () => {
    expect(classify("active", "no", DAYS_AGO(1), NOW)).toBe("drifted");
  });

  it("active + cannot_tell -> healthy", () => {
    expect(classify("active", "cannot_tell", null, NOW)).toBe("healthy");
  });

  it("churned + no -> abandoned", () => {
    expect(classify("churned", "no", DAYS_AGO(1), NOW)).toBe("abandoned");
  });

  it("churned + yes -> captive", () => {
    expect(classify("churned", "yes", null, NOW)).toBe("captive");
  });

  it("churned + cannot_tell -> abandoned", () => {
    expect(classify("churned", "cannot_tell", null, NOW)).toBe("abandoned");
  });

  it("unknown + no for 7 days or more -> suspect", () => {
    expect(classify("unknown", "no", DAYS_AGO(10), NOW)).toBe("suspect");
  });

  it("unknown + no for less than 7 days -> watching", () => {
    expect(classify("unknown", "no", DAYS_AGO(2), NOW)).toBe("watching");
  });

  it("unknown + yes -> healthy", () => {
    expect(classify("unknown", "yes", null, NOW)).toBe("healthy");
  });

  it("unknown + cannot_tell -> healthy", () => {
    expect(classify("unknown", "cannot_tell", null, NOW)).toBe("healthy");
  });
});

describe("classify: 7-day boundary for unknown customers", () => {
  it("6 days 23 hours -> watching", () => {
    expect(classify("unknown", "no", NOW - (6 * DAY + 23 * HOUR), NOW)).toBe(
      "watching"
    );
  });

  it("exactly 7 days -> suspect", () => {
    expect(classify("unknown", "no", DAYS_AGO(7), NOW)).toBe("suspect");
  });

  it("8 days -> suspect", () => {
    expect(classify("unknown", "no", DAYS_AGO(8), NOW)).toBe("suspect");
  });
});

describe("classify: guarantees and inconsistent input", () => {
  // §16.3: an active customer's hostname is never releasable, however long
  // it has not routed to us.
  it("active + no for 30 days -> drifted, never suspect", () => {
    expect(classify("active", "no", DAYS_AGO(30), NOW)).toBe("drifted");
  });

  // §6: "no" without not_routing_since is inconsistent data. Fail safe:
  // watching is not releasable and is re-checked.
  it("unknown + no + null notRoutingSince -> watching", () => {
    expect(classify("unknown", "no", null, NOW)).toBe("watching");
  });

  // Unchecked run-time input must throw, not return undefined.
  it("unexpected customer status -> throws", () => {
    expect(() =>
      classify("Active" as CustomerStatus, "no", DAYS_AGO(1), NOW)
    ).toThrow(/unexpected customer status "Active"/);
  });

  // Without the guard this would fall through to `abandoned`, a releasable
  // class.
  it("churned + unexpected routesToUs -> throws", () => {
    expect(() =>
      classify("churned", "maybe" as RoutesToUs, DAYS_AGO(1), NOW)
    ).toThrow(/unexpected routesToUs "maybe"/);
  });
});
