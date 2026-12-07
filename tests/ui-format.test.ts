// Display helpers for the hostname table and sweep summary. Pure.
import { describe, expect, it, vi } from "vitest";
import { StateSchema } from "../src/core/schemas";
import {
  allHostnames,
  messageTime,
  relativeTime,
  sortHostnames,
  STATE_INFO,
  sweepLine
} from "../src/ui/format";
import type { AgentSweep } from "../src/agent/state";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 5, 12);

describe("STATE_INFO", () => {
  it("has a label, a tone and an explanation for every state", () => {
    for (const s of StateSchema.options) {
      expect(STATE_INFO[s].label.length).toBeGreaterThan(0);
      expect(["good", "info", "warn", "bad", "neutral"]).toContain(
        STATE_INFO[s].tone
      );
      expect(STATE_INFO[s].explain.length).toBeGreaterThan(10);
    }
  });
  it("release candidates look urgent; drifted is a warning, never a candidate", () => {
    expect(STATE_INFO.captive.tone).toBe("bad");
    expect(STATE_INFO.abandoned.tone).toBe("bad");
    expect(STATE_INFO.drifted.tone).toBe("warn");
    expect(STATE_INFO.drifted.explain).toMatch(/never released/i);
  });
  it("watching says it turns suspect after 7 days", () => {
    expect(STATE_INFO.watching.explain).toMatch(/suspect after 7 days/i);
  });
});

describe("sortHostnames", () => {
  it("most urgent first, then by name", () => {
    const rows = [
      { hostname: "b.example.com", state: "healthy" as const },
      { hostname: "z.example.com", state: "captive" as const },
      { hostname: "a.example.com", state: "healthy" as const },
      { hostname: "m.example.com", state: "drifted" as const },
      { hostname: "c.example.com", state: "abandoned" as const },
      { hostname: "w.example.com", state: "watching" as const }
    ];
    expect(sortHostnames(rows).map((r) => r.hostname)).toEqual([
      "z.example.com",
      "c.example.com",
      "m.example.com",
      "w.example.com",
      "a.example.com",
      "b.example.com"
    ]);
  });
  it("does not change its input", () => {
    const rows = [
      { hostname: "b.example.com", state: "healthy" as const },
      { hostname: "a.example.com", state: "captive" as const }
    ];
    sortHostnames(rows);
    expect(rows[0].hostname).toBe("b.example.com");
  });
});

describe("relativeTime", () => {
  it.each([
    [null, "never"],
    [NOW - 10_000, "just now"],
    [NOW - 5 * MIN, "5 min ago"],
    [NOW - 3 * HOUR, "3 h ago"],
    [NOW - DAY, "1 day ago"],
    [NOW - 4 * DAY, "4 days ago"],
    [NOW + 5 * MIN, "just now"]
  ])("%s is %j", (at, text) => {
    expect(relativeTime(at, NOW)).toBe(text);
  });
});

describe("sweepLine", () => {
  const base: AgentSweep = {
    id: 3,
    status: "running",
    started_at: NOW - MIN,
    finished_at: null,
    total: 6,
    checked: 2,
    in_flight: 3,
    pending: 1,
    by_class: {} as AgentSweep["by_class"],
    halted_reason: null,
    flipped: 0
  };
  it.each([
    [null, "No sweep yet"],
    [base, "Sweep 3: checked 2 of 6"],
    [
      { ...base, status: "finished" as const, checked: 6, finished_at: NOW },
      "Sweep 3: finished, 6 of 6 checked"
    ],
    [
      { ...base, status: "halted" as const, halted_reason: "circuit-breaker" },
      "Sweep 3: halted (circuit-breaker)"
    ]
  ])("%#", (sweep, text) => {
    expect(sweepLine(sweep)).toBe(text);
  });
});

describe("allHostnames", () => {
  it("follows next_cursor until the last page", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: { items: [{ id: 1 }, { id: 2 }], next_cursor: "c1" }
      })
      .mockResolvedValueOnce({
        data: { items: [{ id: 3 }], next_cursor: null }
      });
    expect(await allHostnames(list)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(list.mock.calls).toEqual([
      [{ limit: 100 }],
      [{ limit: 100, cursor: "c1" }]
    ]);
  });
  it("stops after 5 pages whatever the server says", async () => {
    const list = vi.fn().mockResolvedValue({
      data: { items: [{ id: 1 }], next_cursor: "again" }
    });
    await allHostnames(list);
    expect(list).toHaveBeenCalledTimes(5);
  });
});

describe("messageTime", () => {
  it("a stamped message: how long ago, and the full time for the tooltip", () => {
    const at = NOW - 5 * MIN;
    expect(messageTime({ created_at: at }, NOW)).toEqual({
      label: "5 min ago",
      title: new Date(at).toLocaleString()
    });
  });

  it.each([
    ["no metadata", undefined],
    ["no time", {}],
    ["a time that is not a number", { created_at: "yesterday" }],
    ["a time that is not finite", { created_at: Number.NaN }],
    ["metadata that is not an object", "x"]
  ])("nothing for %s", (_label, metadata) => {
    expect(messageTime(metadata, NOW)).toBeNull();
  });
});
