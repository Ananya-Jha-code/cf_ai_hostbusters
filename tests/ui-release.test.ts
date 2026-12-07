// The drawer's release status (DESIGN §7, §14): the grace countdown, the
// waiting and releasing lines, "Simulated" in manual mode, the review date
// of a Keep, the failure count, and why Approve is unavailable. Pure.
import { describe, expect, it } from "vitest";
import {
  approveBlocked,
  countdown,
  parseKeepDays,
  releaseStatus
} from "../src/ui/release";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const MANUAL = { demo_mode: false, simulated: true };
const DEMO = { demo_mode: true, simulated: true };

function row(over: Partial<Parameters<typeof releaseStatus>[0]> = {}) {
  return {
    state: "approved" as const,
    release_after: NOW + 90_000,
    kept_until: null,
    release_failures: 0,
    latest_check: { outcome: "evidence" as const },
    ...over
  };
}

describe("countdown", () => {
  it.each([
    [0, "0 s"],
    [59_000, "59 s"],
    [90_000, "1 min 30 s"],
    [3_600_000 + 5 * 60_000, "1 h 5 min"],
    [7 * 86_400_000 + 3 * 3_600_000, "7 d 3 h"],
    [-5_000, "0 s"]
  ])("%d ms is %s", (ms, text) => {
    expect(countdown(ms)).toBe(text);
  });
});

describe("releaseStatus", () => {
  it("approved, in grace: the countdown; demo timing labelled", () => {
    expect(releaseStatus(row(), NOW, MANUAL)).toEqual({
      lines: ["Release in 1 min 30 s, after a fresh check."],
      demo: false
    });
    expect(releaseStatus(row(), NOW, DEMO).demo).toBe(true);
  });

  it("approved, past release_after: re-checking before release", () => {
    expect(
      releaseStatus(row({ release_after: NOW - 1 }), NOW, MANUAL).lines
    ).toEqual(["Grace period over: re-checking before release."]);
  });

  it("approved, past release_after, and the last check failed on DNS: not silent", () => {
    expect(
      releaseStatus(
        row({ release_after: NOW - 1, latest_check: { outcome: "dns_error" } }),
        NOW,
        MANUAL
      ).lines
    ).toEqual(["Waiting: final check couldn't read DNS, retrying"]);
  });

  it("a DNS error during grace is not the final check: the countdown stands", () => {
    expect(
      releaseStatus(
        row({ latest_check: { outcome: "dns_error" } }),
        NOW,
        MANUAL
      ).lines
    ).toEqual(["Release in 1 min 30 s, after a fresh check."]);
  });

  it("failed attempts are counted, with the cap", () => {
    expect(
      releaseStatus(
        row({ release_after: NOW - 1, release_failures: 2 }),
        NOW,
        MANUAL
      ).lines
    ).toEqual([
      "Grace period over: re-checking before release.",
      "2 failed release attempts in a row. At 5 the approval is cancelled."
    ]);
    expect(
      releaseStatus(row({ release_failures: 1 }), NOW, MANUAL).lines[1]
    ).toBe(
      "1 failed release attempt in a row. At 5 the approval is cancelled."
    );
  });

  it("releasing", () => {
    expect(
      releaseStatus(row({ state: "releasing" }), NOW, MANUAL).lines
    ).toEqual(["Releasing: removing it from HostBusters' own list."]);
    expect(
      releaseStatus(row({ state: "releasing" }), NOW, {
        demo_mode: false,
        simulated: false
      }).lines
    ).toEqual(["Releasing: removing it from the inventory."]);
  });

  it("released in manual mode says Simulated and claims no upstream removal", () => {
    const lines = releaseStatus(row({ state: "released" }), NOW, MANUAL).lines;
    expect(lines).toEqual([
      "Simulated: released in HostBusters' own records only. Nothing was removed upstream."
    ]);
  });

  it("kept: the review date", () => {
    expect(
      releaseStatus(
        row({ state: "kept", kept_until: Date.UTC(2027, 0, 5, 12) }),
        NOW,
        MANUAL
      ).lines
    ).toEqual(["Kept: reviewed again on 2027-01-05."]);
  });

  it("any other state: nothing", () => {
    for (const state of ["healthy", "abandoned", "drifted", "unknown"] as const)
      expect(releaseStatus(row({ state }), NOW, MANUAL).lines).toEqual([]);
  });

  it("settings not loaded: no demo label, released says only Released", () => {
    expect(releaseStatus(row(), NOW, null).demo).toBe(false);
    expect(releaseStatus(row({ state: "released" }), NOW, null).lines).toEqual([
      "Released."
    ]);
  });
});

describe("approveBlocked", () => {
  it("releasable and no halt: allowed", () => {
    for (const s of ["suspect", "abandoned", "captive"] as const)
      expect(approveBlocked(s, false)).toBeNull();
  });

  it("drifted says it is never released", () => {
    expect(approveBlocked("drifted", false)).toBe(
      "A drifted hostname is never released: its customer is active."
    );
  });

  it("a halted sweep pauses approvals", () => {
    expect(approveBlocked("captive", true)).toBe(
      "Approvals are paused until the halted sweep is acknowledged."
    );
  });

  it("other states have no Approve at all", () => {
    for (const s of ["healthy", "approved", "released", "kept"] as const)
      expect(approveBlocked(s, false)).toBe("hidden");
  });
});

describe("parseKeepDays", () => {
  it.each([
    ["30", 30],
    ["1", 1],
    ["365", 365]
  ])("%s is %d", (text, days) => {
    expect(parseKeepDays(text)).toBe(days);
  });

  it.each(["0", "366", "1.5", "", "abc", "7 days"])("%s is refused", (text) => {
    expect(parseKeepDays(text)).toBeNull();
  });
});
