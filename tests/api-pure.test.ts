// Pure parts of the REST layer (DESIGN §11, §17): the check-history diff,
// the sliding-window rate limit, and query parsing.
import { describe, expect, it } from "vitest";
import { diffChecks, type CheckForDiff } from "../src/core/check-diff";
import { rateLimit } from "../src/core/rate-limit";
import { parseListQuery, parsePageQuery } from "../src/http/query";

describe("diffChecks", () => {
  const base: CheckForDiff = {
    outcome: "evidence",
    class: "healthy",
    routesToUs: "yes",
    rule: "cname-target",
    findingCodes: ["CNAME_TO_TARGET"],
    addresses: ["104.16.5.5"],
    nameservers: ["ns1.a-dns.net"]
  };

  it("is null without an older check", () => {
    expect(diffChecks(base, null)).toBeNull();
  });

  it("is empty when nothing changed", () => {
    expect(diffChecks(base, { ...base })).toEqual({
      findings_added: [],
      findings_removed: []
    });
  });

  it("reports class, routing, rule, findings, addresses and nameservers", () => {
    const newer: CheckForDiff = {
      outcome: "evidence",
      class: "drifted",
      routesToUs: "no",
      rule: "cname-elsewhere",
      findingCodes: ["CNAME_ELSEWHERE", "NOT_ROUTING_FOR_DAYS"],
      addresses: ["23.45.137.206"],
      nameservers: ["ns1.b-dns.net"]
    };
    expect(diffChecks(newer, base)).toEqual({
      class: { from: "healthy", to: "drifted" },
      routes_to_us: { from: "yes", to: "no" },
      rule: { from: "cname-target", to: "cname-elsewhere" },
      findings_added: ["CNAME_ELSEWHERE", "NOT_ROUTING_FOR_DAYS"],
      findings_removed: ["CNAME_TO_TARGET"],
      addresses: { added: ["23.45.137.206"], removed: ["104.16.5.5"] },
      nameservers: { added: ["ns1.b-dns.net"], removed: ["ns1.a-dns.net"] }
    });
  });

  it("a DNS error against evidence reports the outcome and drops nothing it cannot compare", () => {
    const err: CheckForDiff = {
      outcome: "dns_error",
      class: null,
      routesToUs: null,
      rule: null,
      findingCodes: [],
      addresses: null,
      nameservers: null
    };
    expect(diffChecks(err, base)).toEqual({
      outcome: { from: "evidence", to: "dns_error" },
      class: { from: "healthy", to: null },
      routes_to_us: { from: "yes", to: null },
      rule: { from: "cname-target", to: null },
      findings_added: [],
      findings_removed: ["CNAME_TO_TARGET"]
    });
  });
});

describe("rateLimit", () => {
  const limit = { max: 3, windowMs: 1000 };

  it("allows up to max within the window", () => {
    expect(rateLimit([], limit, 5000)).toEqual({ allowed: true });
    expect(rateLimit([4100, 4500], limit, 5000)).toEqual({ allowed: true });
  });

  it("refuses at max, with the wait until the oldest leaves the window", () => {
    expect(rateLimit([4200, 4500, 4900], limit, 5000)).toEqual({
      allowed: false,
      retryAfterMs: 200
    });
  });

  it("ignores events outside the window", () => {
    expect(rateLimit([3000, 3999, 4000, 4900], limit, 5000)).toEqual({
      allowed: true
    });
  });
});

describe("query parsing", () => {
  const q = (s: string) => new URLSearchParams(s);

  it("list: defaults, state, limit, cursor", () => {
    expect(parseListQuery(q(""))).toEqual({ ok: true, value: { limit: 50 } });
    expect(parseListQuery(q("state=captive&limit=10"))).toEqual({
      ok: true,
      value: { state: "captive", limit: 10 }
    });
  });

  it.each([
    "state=nope",
    "limit=0",
    "limit=101",
    "limit=1.5",
    "limit=x",
    "other=1",
    "state=captive&state=healthy"
  ])("list refuses %j", (s) => {
    expect(parseListQuery(q(s))).toMatchObject({ ok: false });
  });

  it("a cursor that does not decode is invalid-cursor", () => {
    expect(parseListQuery(q("cursor=!!"))).toMatchObject({
      ok: false,
      problem: "invalid-cursor"
    });
    expect(parsePageQuery(q("cursor=AAAA"))).toMatchObject({
      ok: false,
      problem: "invalid-cursor"
    });
  });

  it("page queries take limit and cursor only", () => {
    expect(parsePageQuery(q("limit=5"))).toEqual({
      ok: true,
      value: { limit: 5 }
    });
    expect(parsePageQuery(q("state=captive"))).toMatchObject({
      ok: false,
      problem: "invalid-request"
    });
  });
});
