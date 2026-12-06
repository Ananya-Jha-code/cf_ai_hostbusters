// PUT /settings body validation (DESIGN §11, §12, §14). Pure: unknown JSON
// in, normalized settings or field errors out.
import { describe, expect, it } from "vitest";
import {
  validateSettings,
  type SettingsError,
  type SettingsResult
} from "../src/core/settings";

const VALID = {
  saas_target: "customers.saas-provider.com",
  apex_ips: ["4.236.95.112", "2606:4700:10::/48"],
  grace_days_abandoned: 7,
  grace_days_captive: 1,
  demo_mode: false,
  inventory_source: "manual"
};

function body(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...VALID, ...overrides };
}

function errors(result: SettingsResult): SettingsError[] {
  if (result.ok) throw new Error("expected validation errors");
  return result.errors;
}

function codesFor(result: SettingsResult, field: string): string[] {
  return errors(result)
    .filter((e) => e.field === field)
    .map((e) => e.code);
}

describe("validateSettings: a valid body", () => {
  it("returns camelCase settings", () => {
    expect(validateSettings(VALID)).toEqual({
      ok: true,
      settings: {
        saasTarget: "customers.saas-provider.com",
        apexIps: ["4.236.95.112", "2606:4700:10::/48"],
        graceDaysAbandoned: 7,
        graceDaysCaptive: 1,
        demoMode: false,
        inventorySource: "manual"
      }
    });
  });

  it("normalizes saas_target like an inventory hostname", () => {
    const r = validateSettings(
      body({ saas_target: " Customers.SaaS-Provider.COM. " })
    );
    expect(r.ok && r.settings.saasTarget).toBe("customers.saas-provider.com");
  });

  it("converts an IDN saas_target to punycode", () => {
    const r = validateSettings(body({ saas_target: "kunden.bücher.de" }));
    expect(r.ok && r.settings.saasTarget).toBe("kunden.xn--bcher-kva.de");
  });

  it("trims apex_ips entries", () => {
    const r = validateSettings(body({ apex_ips: [" 4.236.95.112 "] }));
    expect(r.ok && r.settings.apexIps).toEqual(["4.236.95.112"]);
  });

  it("accepts an empty apex_ips list", () => {
    expect(validateSettings(body({ apex_ips: [] })).ok).toBe(true);
  });

  it("accepts demo_mode true", () => {
    const r = validateSettings(body({ demo_mode: true }));
    expect(r.ok && r.settings.demoMode).toBe(true);
  });
});

describe("validateSettings: shape", () => {
  it.each([null, undefined, "settings", 7, [], true])(
    "refuses a non-object body %j",
    (v) => {
      expect(validateSettings(v).ok).toBe(false);
    }
  );

  it.each(Object.keys(VALID))("PUT replaces: %s is required", (field) => {
    const rest: Record<string, unknown> = { ...VALID };
    delete rest[field];
    expect(codesFor(validateSettings(rest), field)).toEqual(["invalid"]);
  });

  it("refuses unknown fields", () => {
    const r = validateSettings(body({ apex_ip: ["1.2.3.4"] }));
    expect(codesFor(r, "apex_ip")).toEqual(["unknown-field"]);
  });

  it("reports every bad field, not only the first", () => {
    const r = validateSettings(
      body({
        saas_target: "*.example.com",
        grace_days_captive: 0,
        demo_mode: "no"
      })
    );
    expect(
      errors(r)
        .map((e) => e.field)
        .sort()
    ).toEqual(["demo_mode", "grace_days_captive", "saas_target"]);
  });
});

describe("validateSettings: saas_target", () => {
  it.each([
    ["", "empty"],
    ["*.saas-provider.com", "wildcard"],
    ["104.16.132.229", "ip-literal"],
    ["localhost", "single-label"],
    ["customers.saas.test", "reserved-suffix"],
    ["co.uk", "public-suffix"],
    ["https://customers.saas-provider.com/", "invalid-characters"],
    ["customers.saas-provider.com:443", "invalid-characters"]
  ])("refuses %j (%s)", (target, reason) => {
    const r = validateSettings(body({ saas_target: target }));
    expect(errors(r)).toEqual([
      { field: "saas_target", code: "invalid-hostname", detail: reason }
    ]);
  });

  it("refuses a non-string", () => {
    expect(
      codesFor(validateSettings(body({ saas_target: 5 })), "saas_target")
    ).toEqual(["invalid"]);
  });
});

describe("validateSettings: apex_ips", () => {
  const field = (i: number) => `apex_ips[${i}]`;
  const one = (entry: string) => validateSettings(body({ apex_ips: [entry] }));

  it.each([
    "4.236.95.112",
    "4.236.95.0/24",
    "2606:4700:10::1",
    "2606:4700:10::/48"
  ])("accepts %s", (entry) => {
    expect(one(entry).ok).toBe(true);
  });

  it.each([
    "",
    "1.2.3",
    "01.2.3.4",
    "1.2.3.4/33",
    "1.2.3.4/024",
    "abc",
    "1.2.3.4/",
    "2606:4700::/129"
  ])("refuses unparseable %j", (entry) => {
    expect(codesFor(one(entry), field(0))).toEqual(["invalid-cidr"]);
  });

  // §12: a wide range would answer rule 4 "yes" for hostnames that are not
  // ours, turning drifted customers healthy and abandoned hostnames captive.
  it.each([
    "4.236.94.0/23",
    "4.0.0.0/8",
    "0.0.0.0/0",
    "2606:4700::/47",
    "2606:4700::/32",
    "::/0"
  ])("refuses a range wider than /24 or /48: %s", (entry) => {
    expect(codesFor(one(entry), field(0))).toEqual(["prefix-too-wide"]);
  });

  it("measures a mapped IPv6 range as the IPv4 range it carries", () => {
    // ::ffff:4.236.94.0/119 is 4.236.94.0/23.
    expect(codesFor(one("::ffff:4.236.94.0/119"), field(0))).toEqual([
      "prefix-too-wide"
    ]);
    expect(one("::ffff:4.236.95.0/120").ok).toBe(true);
  });

  it.each([
    "10.0.0.1",
    "192.168.1.0/24",
    "127.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "192.0.2.10",
    "::1",
    "fd00::/48",
    "fe80::1",
    "2001:db8::/48",
    "::ffff:10.0.0.1"
  ])("refuses private or reserved %s", (entry) => {
    expect(codesFor(one(entry), field(0))).toEqual(["reserved-range"]);
  });

  it("refuses duplicates after parsing", () => {
    const r = validateSettings(
      body({
        apex_ips: [
          "4.236.95.112",
          "4.236.95.0/24",
          "4.236.95.112/32",
          "4.236.95.7/24"
        ]
      })
    );
    expect(errors(r)).toEqual([
      { field: field(2), code: "duplicate", detail: "same as apex_ips[0]" },
      { field: field(3), code: "duplicate", detail: "same as apex_ips[1]" }
    ]);
  });

  it("allows a range and an address inside it", () => {
    expect(
      validateSettings(body({ apex_ips: ["4.236.95.0/24", "4.236.95.112"] })).ok
    ).toBe(true);
  });

  it("accepts 16 entries and refuses 17", () => {
    const ips = Array.from({ length: 17 }, (_, i) => `4.236.95.${i + 1}`);
    expect(validateSettings(body({ apex_ips: ips.slice(0, 16) })).ok).toBe(
      true
    );
    expect(
      codesFor(validateSettings(body({ apex_ips: ips })), "apex_ips")
    ).toEqual(["too-many"]);
  });

  it.each([[["1.2.3.4", 5]], ["4.236.95.112"], [null]])(
    "refuses a non-list or non-string entries: %j",
    (v) => {
      expect(validateSettings(body({ apex_ips: v })).ok).toBe(false);
    }
  );

  it("reports each bad entry by index", () => {
    const r = validateSettings(
      body({ apex_ips: ["4.236.95.112", "10.0.0.1", "x"] })
    );
    expect(errors(r).map((e) => [e.field, e.code])).toEqual([
      [field(1), "reserved-range"],
      [field(2), "invalid-cidr"]
    ]);
  });
});

describe("validateSettings: grace periods", () => {
  it.each([1, 7, 30])("accepts grace_days_abandoned %d", (v) => {
    expect(validateSettings(body({ grace_days_abandoned: v })).ok).toBe(true);
  });

  it.each([0, 31, -1, 1.5, "7", null, Number.NaN])(
    "refuses grace_days_abandoned %j",
    (v) => {
      expect(
        codesFor(
          validateSettings(body({ grace_days_abandoned: v })),
          "grace_days_abandoned"
        )
      ).toEqual(["invalid"]);
    }
  );

  it.each([1, 7])("accepts grace_days_captive %d", (v) => {
    expect(validateSettings(body({ grace_days_captive: v })).ok).toBe(true);
  });

  it.each([0, 8, 2.5, "1"])("refuses grace_days_captive %j", (v) => {
    expect(
      codesFor(
        validateSettings(body({ grace_days_captive: v })),
        "grace_days_captive"
      )
    ).toEqual(["invalid"]);
  });
});

describe("validateSettings: demo_mode and inventory_source", () => {
  // REST JSON, not model input: a real boolean is required, and the string
  // "false" is refused rather than coerced (DESIGN §15 explains the risk).
  it.each(["false", "true", 0, 1, null])("refuses demo_mode %j", (v) => {
    expect(
      codesFor(validateSettings(body({ demo_mode: v })), "demo_mode")
    ).toEqual(["invalid"]);
  });

  it("refuses inventory_source cloudflare until Milestone 5", () => {
    expect(
      errors(validateSettings(body({ inventory_source: "cloudflare" })))
    ).toEqual([
      { field: "inventory_source", code: "unsupported", detail: "cloudflare" }
    ]);
  });

  it.each(["", "Manual", "api", 1])("refuses inventory_source %j", (v) => {
    expect(
      codesFor(
        validateSettings(body({ inventory_source: v })),
        "inventory_source"
      )
    ).toEqual(["invalid"]);
  });
});
