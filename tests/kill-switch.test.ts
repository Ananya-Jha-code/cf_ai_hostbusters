// AI_KILL_SWITCH (DESIGN §17): a wrangler var; only "true" turns model
// calls off, so a missing or misspelt value leaves chat working.
import { describe, expect, it } from "vitest";
import { killSwitchOn } from "../src/ai/kill-switch";

describe("killSwitchOn", () => {
  it.each(["true", "TRUE", " true "])("%j is on", (v) => {
    expect(killSwitchOn(v)).toBe(true);
  });
  it.each([undefined, "", "false", "0", "yes", "1"])("%j is off", (v) => {
    expect(killSwitchOn(v)).toBe(false);
  });
});
