// The demo seed (src/seed/demo.ts) and its synthetic DoH fixture.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizeHostname, registrableDomain } from "../src/core/hostname";
import { validateSettings } from "../src/core/settings";
import { DEMO_HOSTNAMES, DEMO_SETTINGS } from "../src/seed/demo";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/doh/seed.json", import.meta.url), "utf8")
) as { _synthetic: string; responses: Record<string, unknown> };

describe("demo seed", () => {
  it("has 10 to 15 valid, normalized, unique hostnames", () => {
    expect(DEMO_HOSTNAMES.length).toBeGreaterThanOrEqual(10);
    expect(DEMO_HOSTNAMES.length).toBeLessThanOrEqual(15);
    const names = DEMO_HOSTNAMES.map((h) => h.hostname);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names)
      expect(normalizeHostname(name)).toEqual({ ok: true, hostname: name });
  });

  it("covers every customer status", () => {
    expect(new Set(DEMO_HOSTNAMES.map((h) => h.customerStatus))).toEqual(
      new Set(["active", "churned", "unknown"])
    );
  });

  it("its settings pass validation", () => {
    const r = validateSettings({
      saas_target: DEMO_SETTINGS.saasTarget,
      apex_ips: DEMO_SETTINGS.apexIps,
      grace_days_abandoned: DEMO_SETTINGS.graceDaysAbandoned,
      grace_days_captive: DEMO_SETTINGS.graceDaysCaptive,
      demo_mode: DEMO_SETTINGS.demoMode,
      inventory_source: DEMO_SETTINGS.inventorySource
    });
    expect(r.ok).toBe(true);
  });

  it("the fixture is labelled synthetic and answers every base lookup", () => {
    expect(fixture._synthetic).toMatch(/not recordings/i);
    for (const { hostname } of DEMO_HOSTNAMES) {
      expect(fixture.responses).toHaveProperty(`${hostname} A`);
      expect(fixture.responses).toHaveProperty(`${hostname} AAAA`);
      expect(fixture.responses).toHaveProperty(
        `${registrableDomain(hostname)} NS`
      );
    }
  });
});
