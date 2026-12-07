// Several sliding windows at once (DESIGN §17 chat turns: 20 an hour and
// 100 a day). Pure.
import { describe, expect, it } from "vitest";
import { rateLimitAll } from "../src/core/rate-limit";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const limits = [
  { max: 20, windowMs: HOUR },
  { max: 100, windowMs: DAY }
];
const now = 10 * DAY;

describe("rateLimitAll", () => {
  it("allows when every window has room", () => {
    expect(rateLimitAll([], limits, now)).toEqual({ allowed: true });
    const nineteen = Array.from({ length: 19 }, (_, i) => now - i * MIN);
    expect(rateLimitAll(nineteen, limits, now)).toEqual({ allowed: true });
  });

  it("refuses at the hourly limit, until the oldest turn in the hour expires", () => {
    // 20 turns, one a minute, the oldest 19 minutes ago.
    const twenty = Array.from({ length: 20 }, (_, i) => now - i * MIN);
    expect(rateLimitAll(twenty, limits, now)).toEqual({
      allowed: false,
      retryAfterMs: HOUR - 19 * MIN
    });
  });

  it("refuses at the daily limit even when the last hour is quiet", () => {
    // 100 turns, one every 12 minutes, from 2 hours ago back to about 22.
    const hundred = Array.from(
      { length: 100 },
      (_, i) => now - 2 * HOUR - i * 12 * MIN
    );
    const oldest = Math.min(...hundred);
    expect(rateLimitAll(hundred, limits, now)).toEqual({
      allowed: false,
      retryAfterMs: oldest + DAY - now
    });
  });

  it("when both windows are full, waits for the later of the two", () => {
    const hourFull = Array.from({ length: 20 }, (_, i) => now - i * MIN);
    const dayRest = Array.from(
      { length: 80 },
      (_, i) => now - 2 * HOUR - i * MIN
    );
    const all = [...hourFull, ...dayRest];
    const oldest = Math.min(...all);
    const r = rateLimitAll(all, limits, now);
    expect(r).toEqual({
      allowed: false,
      retryAfterMs: Math.max(HOUR - 19 * MIN, oldest + DAY - now)
    });
  });

  it("times outside every window do not count", () => {
    const old = Array.from({ length: 500 }, (_, i) => now - DAY - i);
    expect(rateLimitAll(old, limits, now)).toEqual({ allowed: true });
  });
});
