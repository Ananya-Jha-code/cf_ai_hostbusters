import { describe, expect, it } from "vitest";
import {
  decideRoute,
  routesToUs,
  type DnsEvidence,
  type RoutingInput
} from "../src/core/routes";
import { evidenceFromFixtures } from "./helpers/doh";

// DESIGN §12, "Deriving routes_to_us". Fixtures are spike A recordings;
// inline evidence is synthetic and says so.

// A subset of Cloudflare's published ranges, enough for the fixtures.
const CLOUDFLARE_RANGES = ["104.16.0.0/13", "104.24.0.0/14", "2606:4700::/32"];
const SAAS_TARGET = "customers.saas-provider.test";

function input(
  dns: DnsEvidence,
  overrides: Partial<Omit<RoutingInput, "dns">> = {}
): RoutingInput {
  return {
    dns,
    saasTarget: SAAS_TARGET,
    apexIps: [],
    cloudflareRanges: CLOUDFLARE_RANGES,
    ...overrides
  };
}

// Recorded evidence.
const microsoft = () => evidenceFromFixtures("www.microsoft.com.A.json");
const github = () =>
  evidenceFromFixtures("github.com.A.json", "github.com.AAAA.json");
const cloudflare = () =>
  evidenceFromFixtures("cloudflare.com.A.json", "cloudflare.com.AAAA.json");
const nxdomain = () => evidenceFromFixtures("nxdomain.A.json");

// Synthetic: no CNAME, the given addresses.
const addressesOnly = (...addresses: string[]): DnsEvidence => ({
  kind: "resolved",
  cnameChain: [],
  addresses
});

// Synthetic: the customer CNAMEs to a name in their own zone.
const ownZoneChain = (address: string): DnsEvidence => ({
  kind: "resolved",
  cnameChain: ["edge.brand-customer.com."],
  addresses: [address]
});

describe("fixture helper", () => {
  it("reads the whole CNAME chain from an A answer", () => {
    expect(microsoft()).toEqual({
      kind: "resolved",
      // Normalized by the parser: no trailing dot.
      cnameChain: [
        "www.microsoft.com-c-3.edgekey.net",
        "e13678.dscb.akamaiedge.net"
      ],
      addresses: ["23.45.137.206"]
    });
  });

  it("refuses SERVFAIL: a DNS error is never routing evidence (§13)", () => {
    expect(() => evidenceFromFixtures("dnssec-failed.org.A.json")).toThrow(
      /status 2/
    );
  });
});

describe("rule 3: CNAME chain reaches saas_target -> yes", () => {
  it("target is the last hop", () => {
    const i = input(microsoft(), { saasTarget: "e13678.dscb.akamaiedge.net" });
    expect(routesToUs(i)).toBe("yes");
  });

  it("target is a middle hop", () => {
    const i = input(microsoft(), {
      saasTarget: "www.microsoft.com-c-3.edgekey.net"
    });
    expect(routesToUs(i)).toBe("yes");
  });

  it("compares names case-insensitively, ignoring a trailing dot", () => {
    // Synthetic.
    const dns: DnsEvidence = {
      kind: "resolved",
      cnameChain: ["Customers.SaaS-Provider.TEST."],
      addresses: []
    };
    expect(routesToUs(input(dns))).toBe("yes");
    expect(routesToUs(input(dns, { saasTarget: SAAS_TARGET + "." }))).toBe(
      "yes"
    );
  });

  it("beats addresses outside every list", () => {
    // The Akamai address is outside Cloudflare's ranges and apex_ips.
    const i = input(microsoft(), { saasTarget: "e13678.dscb.akamaiedge.net" });
    expect(routesToUs(i)).toBe("yes");
  });
});

describe("rule 4: any address in apex_ips -> yes", () => {
  it("A-only hostname on the provider's apex IP", () => {
    expect(routesToUs(input(github(), { apexIps: ["4.236.95.112"] }))).toBe(
      "yes"
    );
  });

  it("apex IPs inside Cloudflare's ranges beat cannot_tell", () => {
    // Real apex proxying hands out Cloudflare addresses.
    const apexIps = [
      "104.16.132.229",
      "104.16.133.229",
      "2606:4700::6810:85e5",
      "2606:4700::6810:84e5"
    ];
    expect(routesToUs(input(cloudflare(), { apexIps }))).toBe("yes");
  });

  it("beats a CNAME chain that ends elsewhere", () => {
    // The customer's own name resolves to the provider's apex IP, so
    // traffic lands on us.
    const apexIps = ["104.18.20.5", "104.18.21.5"];
    expect(routesToUs(input(ownZoneChain("104.18.20.5"), { apexIps }))).toBe(
      "yes"
    );
  });

  it("any apex address is enough when others are elsewhere", () => {
    // Synthetic: partial routing to us is not "no".
    const dns = addressesOnly("203.0.113.7", "104.18.20.5");
    expect(routesToUs(input(dns, { apexIps: ["104.18.20.5"] }))).toBe("yes");
  });

  it("accepts apex_ips given as CIDR ranges", () => {
    expect(routesToUs(input(github(), { apexIps: ["4.236.95.0/24"] }))).toBe(
      "yes"
    );
  });
});

describe("rule 5: no", () => {
  it("NXDOMAIN", () => {
    expect(routesToUs(input(nxdomain()))).toBe("no");
  });

  it("no CNAME, no A and no AAAA", () => {
    // Synthetic: the name exists (NOERROR) with no records at all.
    expect(routesToUs(input(addressesOnly()))).toBe("no");
  });

  it("CNAME chain ends elsewhere", () => {
    expect(routesToUs(input(microsoft()))).toBe("no");
  });

  it("CNAME chain ends elsewhere, on a Cloudflare address that is not ours", () => {
    expect(routesToUs(input(ownZoneChain("104.18.20.5")))).toBe("no");
  });

  it("CNAME chain with no addresses that does not reach the target", () => {
    // Synthetic: chain ends at a name with no address records.
    const dns: DnsEvidence = {
      kind: "resolved",
      cnameChain: ["gone.example-host.net."],
      addresses: []
    };
    expect(routesToUs(input(dns))).toBe("no");
  });

  it("A-only hostname outside Cloudflare's ranges and apex_ips", () => {
    expect(routesToUs(input(github()))).toBe("no");
  });

  it("every address outside both lists", () => {
    // Synthetic: documentation-range addresses.
    expect(routesToUs(input(addressesOnly("203.0.113.7", "2001:db8::1")))).toBe(
      "no"
    );
  });

  it("an unparseable address counts as outside both lists", () => {
    // Synthetic: DNS text is untrusted; a leading-zero octet is refused.
    expect(routesToUs(input(addressesOnly("104.016.1.1")))).toBe("no");
  });
});

describe("rule 6: cannot_tell", () => {
  it("Cloudflare addresses with no visible CNAME", () => {
    expect(routesToUs(input(cloudflare()))).toBe("cannot_tell");
  });

  it("a mix of Cloudflare and other addresses", () => {
    // Synthetic: not every address is elsewhere, none is ours.
    expect(
      routesToUs(input(addressesOnly("203.0.113.7", "104.16.132.229")))
    ).toBe("cannot_tell");
  });

  it("an IPv4-mapped Cloudflare address", () => {
    // Synthetic.
    expect(routesToUs(input(addressesOnly("::ffff:104.16.132.229")))).toBe(
      "cannot_tell"
    );
  });
});

describe("precedence: rules 1 and 2", () => {
  it("probe ours -> yes", () => {
    expect(routesToUs(input(github(), { probe: "ours" }))).toBe("yes");
  });

  it("probe not_ours -> no", () => {
    expect(routesToUs(input(cloudflare(), { probe: "not_ours" }))).toBe("no");
  });

  it("probe ours beats Cloudflare status moved", () => {
    const i = input(cloudflare(), { probe: "ours", cloudflareStatus: "moved" });
    expect(routesToUs(i)).toBe("yes");
  });

  it("probe ours beats NXDOMAIN", () => {
    expect(routesToUs(input(nxdomain(), { probe: "ours" }))).toBe("yes");
  });

  it("probe not_ours beats a CNAME chain to the target", () => {
    const i = input(microsoft(), {
      saasTarget: "e13678.dscb.akamaiedge.net",
      probe: "not_ours"
    });
    expect(routesToUs(i)).toBe("no");
  });

  it("probe not_ours beats an apex_ips match", () => {
    const i = input(github(), { apexIps: ["4.236.95.112"], probe: "not_ours" });
    expect(routesToUs(i)).toBe("no");
  });

  it("failed probe is no evidence: falls through to the CNAME rule", () => {
    const i = input(microsoft(), {
      saasTarget: "e13678.dscb.akamaiedge.net",
      probe: "failed"
    });
    expect(routesToUs(i)).toBe("yes");
  });

  it("failed probe is no evidence: falls through to status moved", () => {
    const i = input(cloudflare(), {
      probe: "failed",
      cloudflareStatus: "moved"
    });
    expect(routesToUs(i)).toBe("no");
  });

  it("status moved beats a CNAME chain to the target", () => {
    const i = input(microsoft(), {
      saasTarget: "e13678.dscb.akamaiedge.net",
      cloudflareStatus: "moved"
    });
    expect(routesToUs(i)).toBe("no");
  });

  it("status moved beats an apex_ips match", () => {
    const i = input(github(), {
      apexIps: ["4.236.95.112"],
      cloudflareStatus: "moved"
    });
    expect(routesToUs(i)).toBe("no");
  });

  it("a status other than moved is ignored", () => {
    const i = input(cloudflare(), { cloudflareStatus: "active" });
    expect(routesToUs(i)).toBe("cannot_tell");
  });
});

// decideRoute names the rule that decided the answer, so findings can mark
// the decisive one (§13) without repeating the precedence.
describe("decideRoute: the deciding rule", () => {
  const rule = (i: RoutingInput) => decideRoute(i);

  it.each([
    ["probe ours", input(github(), { probe: "ours" }), "yes", "probe-ours"],
    [
      "probe not ours",
      input(github(), { probe: "not_ours" }),
      "no",
      "probe-not-ours"
    ],
    ["moved", input(github(), { cloudflareStatus: "moved" }), "no", "cf-moved"],
    ["NXDOMAIN", input(nxdomain()), "no", "nxdomain"],
    [
      "chain to target",
      input(microsoft(), { saasTarget: "e13678.dscb.akamaiedge.net" }),
      "yes",
      "cname-target"
    ],
    [
      "apex address",
      input(github(), { apexIps: ["4.236.95.112"] }),
      "yes",
      "apex-ip"
    ],
    ["no records", input(addressesOnly()), "no", "no-records"],
    ["chain elsewhere", input(microsoft()), "no", "cname-elsewhere"],
    ["addresses elsewhere", input(github()), "no", "address-elsewhere"],
    ["cannot tell", input(cloudflare()), "cannot_tell", "cannot-tell"]
  ] as const)("%s", (_label, i, answer, name) => {
    expect(rule(i)).toEqual({ answer, rule: name });
    expect(routesToUs(i)).toBe(answer);
  });

  it("apex beats a chain that ends elsewhere", () => {
    expect(
      rule(input(ownZoneChain("4.236.95.112"), { apexIps: ["4.236.95.112"] }))
    ).toEqual({
      answer: "yes",
      rule: "apex-ip"
    });
  });

  // A refused CNAME target is a CNAME pointing elsewhere (§12), not a name
  // with no records, even when it is the only hop.
  it("a refused target alone is cname-elsewhere, not no-records", () => {
    const dns: DnsEvidence = {
      kind: "resolved",
      cnameChain: [],
      addresses: [],
      refusedTarget: "customers.saas-provider.test."
    };
    expect(rule(input(dns))).toEqual({ answer: "no", rule: "cname-elsewhere" });
  });
});
