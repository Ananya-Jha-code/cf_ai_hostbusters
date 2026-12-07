// The hostname drawer's view of a check (DESIGN §13): the decisive finding
// apart from the rest, the DNS evidence as lines, and each check's changes
// in words. DNS text is sanitized again before it is shown. Pure.
import { describe, expect, it } from "vitest";
import { RLO, ZWSP } from "./helpers/chars";
import { changeLines, evidenceLines, splitFindings } from "../src/ui/detail";

const f = (
  code: string,
  decisive: boolean,
  observed: string | null = null
) => ({
  code,
  record: "CNAME",
  expected: null,
  observed,
  message: `message for ${code}`,
  decisive
});

describe("splitFindings", () => {
  it("the decisive finding apart from the supporting ones", () => {
    const r = splitFindings([
      f("CNAME_ELSEWHERE", false, "x.example.net"),
      f("APEX_IPS_MATCH", true, "8.8.8.8"),
      f("CUSTOMER_CHURNED", false)
    ]);
    expect(r.decisive?.code).toBe("APEX_IPS_MATCH");
    expect(r.supporting.map((x) => x.code)).toEqual([
      "CNAME_ELSEWHERE",
      "CUSTOMER_CHURNED"
    ]);
  });
  it("a DNS error has no decisive finding", () => {
    expect(splitFindings([f("DNS_UNRESOLVABLE", false)]).decisive).toBeNull();
  });
  it("observed DNS text is cleaned", () => {
    const r = splitFindings([
      f("CNAME_ELSEWHERE", true, `evil${RLO}.example${ZWSP}.net`)
    ]);
    expect(r.decisive?.observed).toBe("evil.example.net");
  });
  it("anything that is not a list of findings gives none", () => {
    expect(splitFindings(null)).toEqual({ decisive: null, supporting: [] });
    expect(splitFindings({ code: "X" })).toEqual({
      decisive: null,
      supporting: []
    });
    expect(splitFindings([{ nope: 1 }])).toEqual({
      decisive: null,
      supporting: []
    });
  });
});

describe("evidenceLines", () => {
  it("a resolved name: chain, addresses, nameservers", () => {
    expect(
      evidenceLines("evidence", {
        dns: {
          kind: "resolved",
          cnameChain: ["a.edge.net", "b.edge.net"],
          addresses: ["192.0.2.1", "2001:db8::1"]
        },
        ns: {
          domain: "example.com",
          nameservers: ["ns1.example.net", "ns2.example.net"]
        }
      })
    ).toEqual([
      ["CNAME chain", "a.edge.net → b.edge.net"],
      ["Addresses", "192.0.2.1, 2001:db8::1"],
      ["Nameservers (example.com)", "ns1.example.net, ns2.example.net"]
    ]);
  });
  it("no CNAME, a refused target, NXDOMAIN", () => {
    expect(
      evidenceLines("evidence", {
        dns: {
          kind: "resolved",
          cnameChain: [],
          addresses: [],
          refusedTarget: `bad${ZWSP} name`
        },
        ns: { domain: "example.com", nameservers: [] }
      })
    ).toEqual([
      ["CNAME chain", "none"],
      ["Addresses", "none"],
      ["Refused CNAME target", "bad name"],
      ["Nameservers (example.com)", "none"]
    ]);
    expect(
      evidenceLines("evidence", {
        dns: { kind: "nxdomain" },
        ns: { domain: "example.com", nameservers: [] }
      })
    ).toEqual([
      ["DNS", "NXDOMAIN: the name does not exist"],
      ["Nameservers (example.com)", "none"]
    ]);
  });
  it("a DNS error", () => {
    expect(
      evidenceLines("dns_error", {
        reason: "servfail",
        detail: "SERVFAIL for x.example.com A",
        comments: ["EDE(9): DNSKEY Missing"]
      })
    ).toEqual([
      ["DNS error", "servfail: SERVFAIL for x.example.com A"],
      ["Resolver comment", "EDE(9): DNSKEY Missing"]
    ]);
  });
  it("malformed evidence gives a line saying so, not a crash", () => {
    expect(evidenceLines("evidence", "nonsense")).toEqual([
      ["DNS", "no evidence recorded"]
    ]);
  });
});

describe("changeLines", () => {
  it("the first check has no changes", () => {
    expect(changeLines(null)).toEqual([]);
  });
  it("class, routing, rule, findings and addresses in words", () => {
    expect(
      changeLines({
        class: { from: "healthy", to: "abandoned" },
        routes_to_us: { from: "yes", to: "no" },
        rule: { from: "cname-target", to: "nxdomain" },
        findings_added: ["NXDOMAIN"],
        findings_removed: ["CNAME_TO_TARGET"],
        addresses: { added: [], removed: ["192.0.2.1"] },
        nameservers: { added: ["ns3.example.net"], removed: [] }
      })
    ).toEqual([
      "class healthy → abandoned",
      "routes to us yes → no",
      "rule cname-target → nxdomain",
      "findings +NXDOMAIN −CNAME_TO_TARGET",
      "addresses −192.0.2.1",
      "nameservers +ns3.example.net"
    ]);
  });
  it("no difference", () => {
    expect(changeLines({ findings_added: [], findings_removed: [] })).toEqual([
      "no change"
    ]);
  });
});
