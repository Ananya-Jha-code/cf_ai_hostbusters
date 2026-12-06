// Pure sweep helpers (DESIGN §14 Sweeps): when an in-flight item is done,
// how many checks to start, and the summary counts.
import { describe, expect, it } from "vitest";
import {
  resolveInFlightItem,
  slotsToFill,
  summarizeSweep
} from "../src/core/sweep-plan";

describe("resolveInFlightItem", () => {
  const item = { generation: 3 };

  it("done when a check exists at the item's generation", () => {
    expect(
      resolveInFlightItem(item, {
        state: "abandoned",
        latestCheck: { generation: 3, outcome: "evidence", class: "abandoned" }
      })
    ).toEqual({ kind: "done", outcome: "evidence", class: "abandoned" });
  });

  it("done when a newer check exists (a user check or a retry superseded it)", () => {
    expect(
      resolveInFlightItem(item, {
        state: "healthy",
        latestCheck: { generation: 5, outcome: "dns_error", class: null }
      })
    ).toEqual({ kind: "done", outcome: "dns_error", class: null });
  });

  it("an older check does not count", () => {
    expect(
      resolveInFlightItem(item, {
        state: "healthy",
        latestCheck: { generation: 2, outcome: "evidence", class: "healthy" }
      })
    ).toEqual({ kind: "waiting" });
  });

  it("waiting while no check exists", () => {
    expect(
      resolveInFlightItem(item, { state: "unknown", latestCheck: null })
    ).toEqual({ kind: "waiting" });
  });

  it.each(["kept", "releasing", "released"] as const)(
    "skipped when the row became %s",
    (state) => {
      expect(resolveInFlightItem(item, { state, latestCheck: null })).toEqual({
        kind: "done",
        outcome: "skipped",
        class: null
      });
    }
  );

  it("a check that landed before the row became kept still counts", () => {
    expect(
      resolveInFlightItem(item, {
        state: "kept",
        latestCheck: { generation: 3, outcome: "evidence", class: "suspect" }
      })
    ).toEqual({ kind: "done", outcome: "evidence", class: "suspect" });
  });

  it("skipped when the row is gone", () => {
    expect(resolveInFlightItem(item, null)).toEqual({
      kind: "done",
      outcome: "skipped",
      class: null
    });
  });
});

describe("slotsToFill", () => {
  it.each([
    [0, 10, 5],
    [3, 10, 2],
    [5, 10, 0],
    [7, 10, 0],
    [0, 2, 2],
    [4, 0, 0]
  ])("%d in flight, %d pending -> start %d", (inFlight, pending, expected) => {
    expect(slotsToFill(inFlight, pending)).toBe(expected);
  });
});

describe("summarizeSweep", () => {
  it("counts classes, DNS errors and skipped items, with zeros", () => {
    expect(
      summarizeSweep([
        { outcome: "evidence", class: "healthy" },
        { outcome: "evidence", class: "healthy" },
        { outcome: "evidence", class: "captive" },
        { outcome: "dns_error", class: null },
        { outcome: "skipped", class: null }
      ])
    ).toEqual({
      healthy: 2,
      watching: 0,
      drifted: 0,
      suspect: 0,
      abandoned: 0,
      captive: 1,
      dns_error: 1,
      skipped: 1
    });
  });
});
