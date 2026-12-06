// The settings form and the paste-to-import box (DESIGN §4 step 1, §11).
// The server validates everything again; these give quick, local
// messages and build the request bodies. Pure.
import { describe, expect, it } from "vitest";
import { MAX_IMPORT_ROWS } from "../src/config/limits";
import {
  DEFAULT_FORM,
  fieldErrors,
  formToSettings,
  parseImportText,
  settingsToForm
} from "../src/ui/forms";

describe("parseImportText", () => {
  it("one hostname per line, with an optional customer status and reference", () => {
    expect(
      parseImportText(
        "shop.example.com\nwww.example.org, churned\napp.example.net\tactive\tacct-7\n"
      )
    ).toEqual({
      rows: [
        { hostname: "shop.example.com" },
        { hostname: "www.example.org", customer_status: "churned" },
        {
          hostname: "app.example.net",
          customer_status: "active",
          customer_ref: "acct-7"
        }
      ],
      errors: []
    });
  });

  it("skips blank lines, # comments and a header row", () => {
    expect(
      parseImportText(
        "hostname,customer_status\n\n# old ones\n a.example.com , UNKNOWN \n"
      ).rows
    ).toEqual([{ hostname: "a.example.com", customer_status: "unknown" }]);
  });

  it("a bad customer status is an error for that line; other lines still count", () => {
    expect(parseImportText("a.example.com, gone\nb.example.com")).toEqual({
      rows: [{ hostname: "b.example.com" }],
      errors: [
        {
          line: 1,
          message: "customer status must be active, churned or unknown"
        }
      ]
    });
  });

  it("too many fields on a line is an error", () => {
    expect(parseImportText("a.example.com, active, ref, extra").errors).toEqual(
      [{ line: 1, message: "expected: hostname, customer status, reference" }]
    );
  });

  it(`more than ${MAX_IMPORT_ROWS} rows is one error`, () => {
    const text = Array.from(
      { length: MAX_IMPORT_ROWS + 1 },
      (_, i) => `h${i}.example.com`
    ).join("\n");
    const r = parseImportText(text);
    expect(r.rows).toHaveLength(0);
    expect(r.errors).toEqual([
      { line: 0, message: `at most ${MAX_IMPORT_ROWS} hostnames at a time` }
    ]);
  });

  it("nothing gives nothing", () => {
    expect(parseImportText("  \n\n")).toEqual({ rows: [], errors: [] });
  });
});

describe("settings form", () => {
  it("defaults before the first save", () => {
    expect(settingsToForm(null)).toEqual(DEFAULT_FORM);
    expect(DEFAULT_FORM).toEqual({
      saasTarget: "",
      apexIps: "",
      graceDaysAbandoned: "7",
      graceDaysCaptive: "1",
      demoMode: false
    });
  });

  it("round-trips stored settings", () => {
    const form = settingsToForm({
      saas_target: "t.example.com",
      apex_ips: ["192.0.2.0/24", "2001:db8::/48"],
      grace_days_abandoned: 10,
      grace_days_captive: 2,
      demo_mode: true,
      inventory_source: "manual",
      simulated: true,
      version: 3,
      updated_at: 0
    });
    expect(form.apexIps).toBe("192.0.2.0/24, 2001:db8::/48");
    expect(formToSettings(form)).toEqual({
      ok: true,
      settings: {
        saas_target: "t.example.com",
        apex_ips: ["192.0.2.0/24", "2001:db8::/48"],
        grace_days_abandoned: 10,
        grace_days_captive: 2,
        demo_mode: true,
        inventory_source: "manual"
      }
    });
  });

  it("apex IPs split on commas, spaces and new lines", () => {
    const r = formToSettings({
      ...DEFAULT_FORM,
      saasTarget: "t.example.com",
      apexIps: " 192.0.2.1,\n198.51.100.0/24  2001:db8::1 "
    });
    expect(r.ok && r.settings.apex_ips).toEqual([
      "192.0.2.1",
      "198.51.100.0/24",
      "2001:db8::1"
    ]);
  });

  it("local checks: a target, and whole grace days in range", () => {
    expect(
      formToSettings({
        ...DEFAULT_FORM,
        graceDaysAbandoned: "0",
        graceDaysCaptive: "x"
      })
    ).toEqual({
      ok: false,
      errors: {
        saas_target: "Enter the CNAME target your customers point at.",
        grace_days_abandoned: "A whole number from 1 to 30.",
        grace_days_captive: "A whole number from 1 to 7."
      }
    });
  });
});

describe("fieldErrors", () => {
  it("maps the server's field errors, apex entries by position", () => {
    expect(
      fieldErrors({
        errors: [
          {
            field: "saas_target",
            code: "invalid-hostname",
            detail: "single-label"
          },
          { field: "apex_ips[1]", code: "prefix-too-wide" },
          { field: "apex_ips[2]", code: "invalid-cidr" }
        ]
      })
    ).toEqual({
      saas_target: "invalid-hostname: single-label",
      apex_ips: "entry 2: prefix-too-wide; entry 3: invalid-cidr"
    });
  });
  it("no errors list gives none", () => {
    expect(fieldErrors({ detail: "x" })).toEqual({});
  });
});
