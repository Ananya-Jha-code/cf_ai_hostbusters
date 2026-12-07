// Stored rows are parsed at the edge (DESIGN §13): a bad stored value
// throws here, before it can reach classify() or transition(). Pure: raw
// objects shaped like SQLite rows.
import { describe, expect, it } from "vitest";
import {
  parseCheckRow,
  parseEventRow,
  parseHostnameRow,
  parseSettingsRow
} from "../src/agent/rows";

const HOSTNAME = {
  id: 7,
  hostname: "shop.customer-one.com",
  generation: 2,
  state: "abandoned",
  version: 4,
  customer_ref: "cus_123",
  customer_status: "churned",
  routes_to_us: "no",
  not_routing_since: 1_796_000_000_000,
  release_after: null,
  approved_from: null,
  kept_until: null,
  inventory_ref: null,
  inventory_removed_at: null,
  consecutive_dns_errors: 0,
  last_checked_at: 1_796_100_000_000,
  check_requested_at: 1_796_099_000_000,
  created_at: 1_795_000_000_000,
  updated_at: 1_796_100_000_000,
  release_failures: 0
};

describe("parseHostnameRow", () => {
  it("maps columns to camelCase", () => {
    expect(parseHostnameRow(HOSTNAME)).toEqual({
      id: 7,
      hostname: "shop.customer-one.com",
      generation: 2,
      state: "abandoned",
      version: 4,
      customerRef: "cus_123",
      customerStatus: "churned",
      routesToUs: "no",
      notRoutingSince: 1_796_000_000_000,
      releaseAfter: null,
      approvedFrom: null,
      keptUntil: null,
      inventoryRef: null,
      inventoryRemovedAt: null,
      consecutiveDnsErrors: 0,
      lastCheckedAt: 1_796_100_000_000,
      checkRequestedAt: 1_796_099_000_000,
      createdAt: 1_795_000_000_000,
      updatedAt: 1_796_100_000_000,
      releaseFailures: 0
    });
  });

  it("accepts a fresh row with nulls", () => {
    const r = parseHostnameRow({
      ...HOSTNAME,
      state: "unknown",
      routes_to_us: null,
      not_routing_since: null,
      last_checked_at: null,
      check_requested_at: null,
      customer_ref: null
    });
    expect(r.routesToUs).toBeNull();
  });

  it.each([
    ["state", "deleted"],
    ["state", null],
    ["customer_status", "Churned"],
    ["routes_to_us", "maybe"],
    ["approved_from", "pending"],
    ["generation", -1],
    ["version", 1.5],
    ["id", "7"],
    ["not_routing_since", "yesterday"],
    ["hostname", null]
  ])("throws on a bad %s (%j)", (field, value) => {
    expect(() => parseHostnameRow({ ...HOSTNAME, [field]: value })).toThrow();
  });
});

describe("parseCheckRow", () => {
  const CHECK = {
    id: 3,
    hostname_id: 7,
    generation: 2,
    sweep_id: null,
    started_at: 1,
    finished_at: 2,
    outcome: "evidence",
    class: "abandoned",
    routes_to_us: "no",
    rule: "nxdomain",
    evidence_json: "{}",
    findings_json: "[]"
  };

  it("maps an evidence check", () => {
    expect(parseCheckRow(CHECK)).toMatchObject({
      hostnameId: 7,
      outcome: "evidence",
      class: "abandoned",
      routesToUs: "no",
      rule: "nxdomain"
    });
  });

  it("maps a dns_error check with no class", () => {
    expect(
      parseCheckRow({
        ...CHECK,
        outcome: "dns_error",
        class: null,
        routes_to_us: null,
        rule: null
      })
    ).toMatchObject({ outcome: "dns_error", class: null });
  });

  it.each([
    ["outcome", "ok"],
    ["class", "approved"],
    ["rule", "made-up"]
  ])("throws on a bad %s", (field, value) => {
    expect(() => parseCheckRow({ ...CHECK, [field]: value })).toThrow();
  });
});

describe("parseEventRow", () => {
  const EVENT = {
    id: 1,
    hostname_id: 7,
    generation: 0,
    from_state: null,
    to_state: "unknown",
    actor: "user",
    reason: "import",
    check_id: null,
    kept_until: null,
    at: 5
  };

  it("maps an event", () => {
    expect(parseEventRow(EVENT)).toEqual({
      id: 1,
      hostnameId: 7,
      generation: 0,
      fromState: null,
      toState: "unknown",
      actor: "user",
      reason: "import",
      checkId: null,
      keptUntil: null,
      at: 5
    });
  });

  it("throws on an unknown actor", () => {
    expect(() => parseEventRow({ ...EVENT, actor: "admin" })).toThrow();
  });
});

describe("parseSettingsRow", () => {
  const SETTINGS = {
    id: 1,
    saas_target: "customers.saas-provider.com",
    apex_ips_json: '["4.236.95.112"]',
    grace_days_abandoned: 7,
    grace_days_captive: 1,
    demo_mode: 0,
    inventory_source: "manual",
    version: 3,
    updated_at: 9
  };

  it("maps settings, with demo_mode as a boolean and apex IPs as a list", () => {
    expect(parseSettingsRow(SETTINGS)).toEqual({
      saasTarget: "customers.saas-provider.com",
      apexIps: ["4.236.95.112"],
      graceDaysAbandoned: 7,
      graceDaysCaptive: 1,
      demoMode: false,
      inventorySource: "manual",
      version: 3,
      updatedAt: 9
    });
  });

  it.each([
    ["apex_ips_json", "not json"],
    ["apex_ips_json", "[1,2]"],
    ["demo_mode", 2],
    ["inventory_source", "api"]
  ])("throws on a bad %s", (field, value) => {
    expect(() => parseSettingsRow({ ...SETTINGS, [field]: value })).toThrow();
  });
});
