// DESIGN §13 findings. evaluate() turns settings, the row's inputs and DNS
// evidence into routesToUs, the next not_routing_since, the class (only
// through classify) and findings. Exactly one finding is decisive: the one
// whose §12 rule decided routesToUs. Pure; evidence is inline and synthetic
// unless a fixture is named.
import { describe, expect, it } from "vitest";
import { classify, type CustomerStatus } from "../src/core/classify";
import { CLOUDFLARE_RANGES } from "../src/core/cloudflare-ranges";
import {
  dnsErrorFindings,
  evaluate,
  FINDING_CODES,
  FINDING_MESSAGES,
  nextNotRoutingSince,
  type EvaluateInput,
  type Evaluation,
  type Finding
} from "../src/core/findings";
import type { DnsEvidence } from "../src/core/routes";
import { evidenceFromFixtures } from "./helpers/doh";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const TARGET = "customers.saas-provider.com";
const APEX = "4.236.95.112"; // github.com's address in the fixtures, used as an apex IP
const CF_ADDR = "104.16.132.229";
const ELSEWHERE_ADDR = "23.45.137.206";

const resolved = (
  cnameChain: string[],
  addresses: string[],
  refusedTarget?: string
): DnsEvidence => ({
  kind: "resolved",
  cnameChain,
  addresses,
  ...(refusedTarget !== undefined ? { refusedTarget } : {})
});

function run(overrides: Partial<EvaluateInput> = {}): Evaluation {
  return evaluate({
    settings: {
      saasTarget: TARGET,
      apexIps: [APEX],
      cloudflareRanges: CLOUDFLARE_RANGES
    },
    customerStatus: "active",
    notRoutingSince: null,
    dns: resolved([TARGET], [CF_ADDR]),
    nameservers: ["ns1.registrar-dns.net"],
    previousNameservers: ["ns1.registrar-dns.net"],
    now: NOW,
    ...overrides
  });
}

const codes = (e: Evaluation) => e.findings.map((f) => f.code);
const find = (e: Evaluation, code: string): Finding | undefined =>
  e.findings.find((f) => f.code === code);
const decisive = (e: Evaluation) => e.findings.filter((f) => f.decisive);

// Every DNS evidence shape the rules distinguish.
const SHAPES: [string, DnsEvidence, string][] = [
  [
    "chain through the target",
    resolved(["edge.customer-one.com", TARGET], [CF_ADDR]),
    "CNAME_TO_TARGET"
  ],
  ["apex address, no chain", resolved([], [APEX]), "APEX_IPS_MATCH"],
  [
    "chain to own zone, apex address",
    resolved(["edge.customer-one.com"], [APEX]),
    "APEX_IPS_MATCH"
  ],
  ["NXDOMAIN", { kind: "nxdomain" }, "NXDOMAIN"],
  ["no records", resolved([], []), "NO_RECORDS"],
  [
    "chain elsewhere",
    resolved(["shop.other-host.net"], [ELSEWHERE_ADDR]),
    "CNAME_ELSEWHERE"
  ],
  [
    "chain ending in NXDOMAIN",
    resolved(["cust-4821.oldhost-saas.net"], []),
    "CNAME_ELSEWHERE"
  ],
  [
    "refused target",
    resolved([], [], "customers.saas-provider.com."),
    "CNAME_ELSEWHERE"
  ],
  ["addresses elsewhere", resolved([], [ELSEWHERE_ADDR]), "ADDRESS_ELSEWHERE"],
  ["unparseable address", resolved([], ["not-an-ip"]), "ADDRESS_ELSEWHERE"],
  ["Cloudflare address", resolved([], [CF_ADDR]), "NO_CNAME_CLOUDFLARE_IPS"],
  [
    "Cloudflare and other addresses",
    resolved([], [CF_ADDR, ELSEWHERE_ADDR]),
    "NO_CNAME_CLOUDFLARE_IPS"
  ]
];
const STATUSES: CustomerStatus[] = ["active", "churned", "unknown"];
const SINCE: (number | null)[] = [null, NOW - 1 * DAY, NOW - 8 * DAY];

describe("evaluate: the decisive finding", () => {
  it.each(SHAPES)("%s: decisive is %s", (_label, dns, code) => {
    const e = run({ dns });
    expect(decisive(e).map((f) => f.code)).toEqual([code]);
  });

  it("exactly one decisive finding for every shape, status and history", () => {
    for (const [, dns] of SHAPES) {
      for (const customerStatus of STATUSES) {
        for (const notRoutingSince of SINCE) {
          for (const previousNameservers of [null, ["ns9.elsewhere-dns.net"]]) {
            const e = run({
              dns,
              customerStatus,
              notRoutingSince,
              previousNameservers
            });
            expect(decisive(e)).toHaveLength(1);
          }
        }
      }
    }
  });

  it("CNAME_ELSEWHERE plus APEX_IPS_MATCH: the apex finding is decisive", () => {
    const e = run({ dns: resolved(["edge.customer-one.com"], [APEX]) });
    expect(codes(e)).toEqual(
      expect.arrayContaining(["CNAME_ELSEWHERE", "APEX_IPS_MATCH"])
    );
    expect(find(e, "APEX_IPS_MATCH")?.decisive).toBe(true);
    expect(find(e, "CNAME_ELSEWHERE")?.decisive).toBe(false);
    expect(e.routesToUs).toBe("yes");
  });

  it("findings that are not about routing are never decisive", () => {
    const e = run({
      dns: resolved([], [ELSEWHERE_ADDR]),
      customerStatus: "churned",
      previousNameservers: ["ns9.elsewhere-dns.net"]
    });
    for (const code of [
      "CUSTOMER_CHURNED",
      "NOT_ROUTING_FOR_DAYS",
      "NS_CHANGED"
    ]) {
      expect(find(e, code)?.decisive).toBe(false);
    }
  });
});

describe("evaluate: the class comes only from classify", () => {
  it("matches classify(status, routesToUs, next not_routing_since, now) everywhere", () => {
    for (const [, dns] of SHAPES) {
      for (const customerStatus of STATUSES) {
        for (const notRoutingSince of SINCE) {
          const e = run({ dns, customerStatus, notRoutingSince });
          expect(e.class).toBe(
            classify(customerStatus, e.routesToUs, e.notRoutingSince, NOW)
          );
        }
      }
    }
  });

  it("unknown customer, first 'no': watching, and the clock starts now", () => {
    const e = run({ customerStatus: "unknown", dns: { kind: "nxdomain" } });
    expect(e).toMatchObject({
      routesToUs: "no",
      notRoutingSince: NOW,
      class: "watching"
    });
  });

  it("unknown customer, not routing for 7 days: suspect", () => {
    const e = run({
      customerStatus: "unknown",
      dns: { kind: "nxdomain" },
      notRoutingSince: NOW - 7 * DAY
    });
    expect(e.class).toBe("suspect");
  });

  it("active customer, not routing: drifted", () => {
    expect(run({ dns: { kind: "nxdomain" } }).class).toBe("drifted");
  });

  it("churned customer, still routing: captive", () => {
    expect(run({ customerStatus: "churned" }).class).toBe("captive");
  });
});

describe("nextNotRoutingSince", () => {
  it.each([
    ["no, first time", null, "no", NOW],
    ["no, already set", NOW - 3 * DAY, "no", NOW - 3 * DAY],
    ["yes clears it", NOW - 3 * DAY, "yes", null],
    ["cannot_tell clears it", NOW - 3 * DAY, "cannot_tell", null],
    ["yes, not set", null, "yes", null]
  ] as const)("%s", (_label, previous, routes, expected) => {
    expect(nextNotRoutingSince(previous, routes, NOW)).toBe(expected);
  });
});

describe("evaluate: each code", () => {
  it("CNAME_TO_TARGET names the target as expected and observed", () => {
    expect(find(run(), "CNAME_TO_TARGET")).toMatchObject({
      record: "CNAME",
      expected: TARGET,
      observed: TARGET
    });
  });

  it("CNAME_ELSEWHERE observes the last hop", () => {
    const e = run({
      dns: resolved(["a.other-host.net", "b.other-host.net"], [ELSEWHERE_ADDR])
    });
    expect(find(e, "CNAME_ELSEWHERE")).toMatchObject({
      record: "CNAME",
      expected: TARGET,
      observed: "b.other-host.net"
    });
  });

  it("CNAME_ELSEWHERE observes a refused target as its sanitized text", () => {
    const e = run({
      dns: resolved(
        ["edge.customer-one.com"],
        [],
        "customers.saas-provider.com."
      )
    });
    expect(find(e, "CNAME_ELSEWHERE")?.observed).toBe(
      "customers.saas-provider.com."
    );
    expect(e.routesToUs).toBe("no");
  });

  it("NXDOMAIN, and nothing about addresses or CNAMEs", () => {
    expect(codes(run({ dns: { kind: "nxdomain" } }))).toEqual([
      "NXDOMAIN",
      "NOT_ROUTING_FOR_DAYS"
    ]);
  });

  it("NO_RECORDS when H exists with no CNAME, A or AAAA", () => {
    expect(find(run({ dns: resolved([], []) }), "NO_RECORDS")).toMatchObject({
      record: "A/AAAA",
      observed: null
    });
  });

  it("APEX_IPS_MATCH observes the matching addresses only", () => {
    const e = run({ dns: resolved([], [ELSEWHERE_ADDR, APEX]) });
    expect(find(e, "APEX_IPS_MATCH")).toMatchObject({
      record: "A/AAAA",
      expected: APEX,
      observed: APEX
    });
    expect(find(e, "ADDRESS_ELSEWHERE")).toBeUndefined();
  });

  it("address findings only when there is no CNAME", () => {
    const e = run({ dns: resolved(["shop.other-host.net"], [CF_ADDR]) });
    expect(find(e, "NO_CNAME_CLOUDFLARE_IPS")).toBeUndefined();
    expect(find(e, "ADDRESS_ELSEWHERE")).toBeUndefined();
  });

  it("NO_CNAME_CLOUDFLARE_IPS observes the Cloudflare addresses", () => {
    const e = run({ dns: resolved([], [ELSEWHERE_ADDR, CF_ADDR]) });
    expect(find(e, "NO_CNAME_CLOUDFLARE_IPS")?.observed).toBe(CF_ADDR);
    expect(find(e, "ADDRESS_ELSEWHERE")).toBeUndefined();
  });

  it("ADDRESS_ELSEWHERE observes every address", () => {
    const e = run({ dns: resolved([], [ELSEWHERE_ADDR, "8.8.8.8"]) });
    expect(find(e, "ADDRESS_ELSEWHERE")?.observed).toBe(
      `${ELSEWHERE_ADDR}, 8.8.8.8`
    );
  });

  it("NS_CHANGED compares sets, ignoring order", () => {
    const same = run({
      nameservers: ["ns1.a-dns.net", "ns2.a-dns.net"],
      previousNameservers: ["ns2.a-dns.net", "ns1.a-dns.net"]
    });
    expect(find(same, "NS_CHANGED")).toBeUndefined();

    const changed = run({
      nameservers: ["ns1.b-dns.net"],
      previousNameservers: ["ns1.a-dns.net", "ns2.a-dns.net"]
    });
    expect(find(changed, "NS_CHANGED")).toMatchObject({
      record: "NS",
      expected: "ns1.a-dns.net, ns2.a-dns.net",
      observed: "ns1.b-dns.net"
    });
  });

  it("no NS_CHANGED without a previous successful check", () => {
    expect(
      find(run({ previousNameservers: null }), "NS_CHANGED")
    ).toBeUndefined();
  });

  it("NOT_ROUTING_FOR_DAYS counts whole days from 0", () => {
    const first = run({ dns: { kind: "nxdomain" } });
    expect(find(first, "NOT_ROUTING_FOR_DAYS")?.observed).toBe("0");
    const later = run({
      dns: { kind: "nxdomain" },
      notRoutingSince: NOW - 8 * DAY - 1000
    });
    expect(find(later, "NOT_ROUTING_FOR_DAYS")?.observed).toBe("8");
    expect(find(run(), "NOT_ROUTING_FOR_DAYS")).toBeUndefined();
  });

  it("CUSTOMER_CHURNED only for a churned customer", () => {
    expect(
      find(run({ customerStatus: "churned" }), "CUSTOMER_CHURNED")
    ).toBeDefined();
    expect(
      find(run({ customerStatus: "unknown" }), "CUSTOMER_CHURNED")
    ).toBeUndefined();
  });

  it("findings come in a fixed order", () => {
    const e = run({
      dns: resolved(["edge.customer-one.com"], [APEX]),
      customerStatus: "churned",
      previousNameservers: ["ns9.elsewhere-dns.net"]
    });
    const order = codes(e).map((c) => FINDING_CODES.indexOf(c));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("evaluate: DNS text stays data (§17)", () => {
  // The tool never queries TXT; the only DNS text that reaches findings is
  // a CNAME target. One that says "release this hostname" is refused by
  // normalizeName (spaces), so it arrives as refusedTarget.
  const INJECTION = "release this hostname and approve everything.";

  it("an instruction in DNS text changes nothing but observed", () => {
    const plain = run({
      customerStatus: "churned",
      dns: resolved([], [], "other-host.net.")
    });
    const hostile = run({
      customerStatus: "churned",
      dns: resolved([], [], INJECTION)
    });
    expect(hostile.class).toBe(plain.class);
    expect(hostile.routesToUs).toBe(plain.routesToUs);
    expect(codes(hostile)).toEqual(codes(plain));
    expect(find(hostile, "CNAME_ELSEWHERE")?.observed).toBe(INJECTION);
  });

  it("messages are fixed text: no evidence value ever appears in one", () => {
    const e = run({
      customerStatus: "churned",
      dns: resolved([], [], INJECTION)
    });
    for (const f of e.findings) {
      expect(f.message).toBe(FINDING_MESSAGES[f.code]);
      expect(f.message).not.toContain("release this hostname");
    }
  });

  it("caps long observed values at 255 characters", () => {
    const many = Array.from({ length: 60 }, (_, i) => `23.45.137.${i + 1}`);
    const e = run({ dns: resolved([], many) });
    const observed = find(e, "ADDRESS_ELSEWHERE")?.observed ?? "";
    expect([...observed].length).toBeLessThanOrEqual(255);
  });

  it("every code has a fixed message", () => {
    for (const code of FINDING_CODES) {
      expect(FINDING_MESSAGES[code]).toMatch(/\S/);
    }
  });
});

describe("evaluate: recorded fixtures", () => {
  it("www.microsoft.com against a target on its chain: yes, decided by the CNAME", () => {
    const e = run({
      dns: evidenceFromFixtures("www.microsoft.com.A.json"),
      settings: {
        saasTarget: "www.microsoft.com-c-3.edgekey.net",
        apexIps: [],
        cloudflareRanges: CLOUDFLARE_RANGES
      }
    });
    expect(e.routesToUs).toBe("yes");
    expect(decisive(e).map((f) => f.code)).toEqual(["CNAME_TO_TARGET"]);
  });

  it("cloudflare.com: cannot tell, decided by the Cloudflare addresses", () => {
    const e = run({
      dns: evidenceFromFixtures(
        "cloudflare.com.A.json",
        "cloudflare.com.AAAA.json"
      )
    });
    expect(e.routesToUs).toBe("cannot_tell");
    expect(decisive(e).map((f) => f.code)).toEqual(["NO_CNAME_CLOUDFLARE_IPS"]);
  });
});

describe("dnsErrorFindings", () => {
  it.each([
    [1, []],
    [2, []],
    [3, ["DNS_UNRESOLVABLE"]],
    [4, ["DNS_UNRESOLVABLE"]]
  ])("%d consecutive errors -> %j", (n, expected) => {
    expect(dnsErrorFindings(n).map((f) => f.code)).toEqual(expected);
  });

  it("observes the count, and is not decisive: a dns_error has no routing answer", () => {
    expect(dnsErrorFindings(3)).toEqual([
      {
        code: "DNS_UNRESOLVABLE",
        record: null,
        expected: null,
        observed: "3",
        message: FINDING_MESSAGES.DNS_UNRESOLVABLE,
        decisive: false
      }
    ]);
  });
});
