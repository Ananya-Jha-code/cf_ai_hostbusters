// Evidence collection (DESIGN §12, evidence 1 to 3): A and AAAA of H (the
// CNAME chain comes from their answers), NS of the registrable domain, per-
// hop CNAME fallback, the 12-lookup budget, and every way a check becomes a
// dns_error (§13: a DNS failure never produces a class). Recorded fixtures
// where spike A has them; inline JSON is synthetic and says so.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RLO, ZWSP } from "./helpers/chars";
import { routesToUs } from "../src/core/routes";
import type { LookupResult } from "../src/dns/client";
import { parseDohJson, RR } from "../src/dns/doh-json";
import { collectEvidence, type CollectResult } from "../src/dns/evidence";
import { normalizeName } from "../src/core/hostname";

const TYPE_NAME: Record<number, string> = {
  1: "A",
  2: "NS",
  5: "CNAME",
  28: "AAAA"
};

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/doh/${name}`, import.meta.url), "utf8");

interface Rec {
  name: string;
  type: number;
  data: string;
  TTL?: number;
}

/** Synthetic DoH JSON. */
function doh(
  name: string,
  type: number,
  opts: {
    status?: number;
    answer?: Rec[];
    authority?: Rec[];
    tc?: boolean;
    comment?: string[];
  } = {}
): string {
  const ttl = (r: Rec) => ({ TTL: 300, ...r });
  return JSON.stringify({
    Status: opts.status ?? 0,
    TC: opts.tc ?? false,
    Question: [{ name, type }],
    ...(opts.answer ? { Answer: opts.answer.map(ttl) } : {}),
    ...(opts.authority ? { Authority: opts.authority.map(ttl) } : {}),
    ...(opts.comment ? { Comment: opts.comment } : {})
  });
}
const soa = (zone: string): Rec => ({
  name: zone,
  type: RR.SOA,
  data: `ns1.${zone}. hostmaster.${zone}. 1 7200 3600 1209600 300`
});
/** NOERROR with no records of the asked type: NODATA, with an SOA. */
const nodata = (name: string, type: number, zone: string) =>
  doh(name, type, { authority: [soa(zone)] });
const ns = (domain: string, ...servers: string[]) =>
  doh(domain, RR.NS, {
    answer: servers.map((s) => ({ name: domain, type: RR.NS, data: `${s}.` }))
  });

type Scripted = string | Extract<LookupResult, { ok: false }>;

/** A lookup fake: responses keyed by "name TYPE", parsed by the real parser. */
function lookups(table: Record<string, Scripted>) {
  const calls: string[] = [];
  const lookup = async (name: string, type: number): Promise<LookupResult> => {
    const key = `${name} ${TYPE_NAME[type]}`;
    calls.push(key);
    const entry = table[key];
    if (entry === undefined)
      throw new Error(`test setup: no response for ${key}`);
    if (typeof entry !== "string") return entry;
    const qname = normalizeName(name);
    if (!qname.ok) throw new Error("test setup: bad name");
    const parsed = parseDohJson(entry, { name: qname.hostname, type });
    if (!parsed.ok)
      return {
        ok: false,
        failure: "malformed",
        detail: parsed.detail,
        attempts: 1
      };
    return { ok: true, response: parsed.response, attempts: 1 };
  };
  return { lookup, calls };
}

function evidence(r: CollectResult) {
  if (r.kind !== "evidence")
    throw new Error(`expected evidence, got ${r.kind}: ${r.reason}`);
  return r;
}

function dnsError(r: CollectResult) {
  if (r.kind !== "dns_error") throw new Error("expected dns_error");
  return r;
}

describe("collectEvidence: recorded fixtures", () => {
  it("www.microsoft.com: the chain from the A answer, addresses at its end", async () => {
    const { lookup, calls } = lookups({
      "www.microsoft.com A": fixture("www.microsoft.com.A.json"),
      // Synthetic: the AAAA answer repeats the chain and has no AAAA (NODATA).
      "www.microsoft.com AAAA": doh("www.microsoft.com", RR.AAAA, {
        answer: [
          {
            name: "www.microsoft.com",
            type: RR.CNAME,
            data: "www.microsoft.com-c-3.edgekey.net."
          },
          {
            name: "www.microsoft.com-c-3.edgekey.net",
            type: RR.CNAME,
            data: "e13678.dscb.akamaiedge.net."
          }
        ],
        authority: [soa("dscb.akamaiedge.net")]
      }),
      "microsoft.com NS": ns(
        "microsoft.com",
        "ns1-39.azure-dns.com",
        "ns2-39.azure-dns.net"
      )
    });
    const r = evidence(await collectEvidence("www.microsoft.com", { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: [
        "www.microsoft.com-c-3.edgekey.net",
        "e13678.dscb.akamaiedge.net"
      ],
      addresses: ["23.45.137.206"]
    });
    expect(r.ns).toEqual({
      domain: "microsoft.com",
      nameservers: ["ns1-39.azure-dns.com", "ns2-39.azure-dns.net"]
    });
    expect(calls.sort()).toEqual([
      "microsoft.com NS",
      "www.microsoft.com A",
      "www.microsoft.com AAAA"
    ]);
  });

  it("cloudflare.com: no CNAME, IPv4 and IPv6 addresses", async () => {
    const { lookup } = lookups({
      "cloudflare.com A": fixture("cloudflare.com.A.json"),
      "cloudflare.com AAAA": fixture("cloudflare.com.AAAA.json"),
      "cloudflare.com NS": ns(
        "cloudflare.com",
        "ns3.cloudflare.com",
        "ns4.cloudflare.com"
      )
    });
    const r = evidence(await collectEvidence("cloudflare.com", { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: [],
      addresses: [
        "104.16.132.229",
        "104.16.133.229",
        "2606:4700::6810:85e5",
        "2606:4700::6810:84e5"
      ]
    });
  });

  it("github.com: an A record, and AAAA NODATA is not an error", async () => {
    const { lookup } = lookups({
      "github.com A": fixture("github.com.A.json"),
      "github.com AAAA": fixture("github.com.AAAA.json"),
      "github.com NS": ns("github.com", "dns1.p08.nsone.net")
    });
    const r = evidence(await collectEvidence("github.com", { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: [],
      addresses: ["4.236.95.112"]
    });
  });

  it("NXDOMAIN for H is evidence, not an error", async () => {
    const name = "hostbusters-spike-nx-7q2x9.com";
    const { lookup } = lookups({
      [`${name} A`]: fixture("nxdomain.A.json"),
      [`${name} AAAA`]: doh(name, RR.AAAA, {
        status: 3,
        authority: [soa("com")]
      }),
      [`${name} NS`]: doh(name, RR.NS, { status: 3, authority: [soa("com")] })
    });
    const r = evidence(await collectEvidence(name, { lookup }));
    expect(r.dns).toEqual({ kind: "nxdomain" });
    expect(r.ns).toEqual({ domain: name, nameservers: [] });
  });

  // DESIGN gap 4 (M2 plan): NXDOMAIN at the end of a chain keeps the chain,
  // so H exists and points elsewhere.
  it("synthetic: a chain ending in NXDOMAIN keeps its chain, no addresses", async () => {
    const h = "shop.gone-customer.com";
    const { lookup } = lookups({
      [`${h} A`]: fixture("synthetic-chain-nxdomain.A.json"),
      [`${h} AAAA`]: doh(h, RR.AAAA, {
        status: 3,
        answer: [
          { name: h, type: RR.CNAME, data: "cust-4821.oldhost-saas.net." }
        ],
        authority: [soa("oldhost-saas.net")]
      }),
      "gone-customer.com NS": ns("gone-customer.com", "ns1.registrar-dns.net")
    });
    const r = evidence(await collectEvidence(h, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: ["cust-4821.oldhost-saas.net"],
      addresses: []
    });
    const answer = routesToUs({
      dns: r.dns,
      saasTarget: "customers.saas-provider.com",
      apexIps: [],
      cloudflareRanges: []
    });
    expect(answer).toBe("no");
  });

  it("SERVFAIL is a dns_error carrying the EDE comment", async () => {
    const { lookup } = lookups({
      "dnssec-failed.org A": fixture("dnssec-failed.org.A.json"),
      "dnssec-failed.org AAAA": doh("dnssec-failed.org", RR.AAAA, {
        status: 2
      }),
      "dnssec-failed.org NS": doh("dnssec-failed.org", RR.NS, { status: 2 })
    });
    const r = dnsError(await collectEvidence("dnssec-failed.org", { lookup }));
    expect(r.reason).toBe("servfail");
    expect(r.comments).toEqual([
      "EDE(9): DNSKEY Missing no SEP matching the DS found for dnssec-failed.org."
    ]);
    expect(
      r.lookups.find((l) => l.name === "dnssec-failed.org" && l.type === "A")
    ).toEqual({
      name: "dnssec-failed.org",
      type: "A",
      outcome: "SERVFAIL",
      attempts: 1
    });
  });
});

// Synthetic from here on.
const H = "shop.customer-one.com";
const DOMAIN = "customer-one.com";
const TARGET = "customers.saas-provider.com";

/** A and AAAA for H through the given chain; addresses at the end. */
function chainAnswers(chain: string[], v4: string[] = [], v6: string[] = []) {
  const hops = (type: number) => {
    const recs: Rec[] = [];
    let owner = H;
    for (const t of chain) {
      recs.push({ name: owner, type: RR.CNAME, data: `${t}.` });
      owner = t;
    }
    const addrs = type === RR.A ? v4 : v6;
    for (const a of addrs) recs.push({ name: owner, type, data: a });
    return doh(H, type, {
      answer: recs,
      ...(addrs.length === 0 ? { authority: [soa("zone.net")] } : {})
    });
  };
  return {
    [`${H} A`]: hops(RR.A),
    [`${H} AAAA`]: hops(RR.AAAA),
    [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net")
  };
}

describe("collectEvidence: chains", () => {
  it("a chain through the SaaS target routes to us", async () => {
    const { lookup } = lookups(
      chainAnswers([TARGET, "edge-7.saas-provider.net"], ["104.16.5.5"])
    );
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toMatchObject({
      cnameChain: [TARGET, "edge-7.saas-provider.net"]
    });
    expect(
      routesToUs({
        dns: r.dns,
        saasTarget: TARGET,
        apexIps: [],
        cloudflareRanges: []
      })
    ).toBe("yes");
  });

  it("accepts exactly 8 hops", async () => {
    const chain = Array.from({ length: 8 }, (_, i) => `hop${i}.chain-host.net`);
    const { lookup } = lookups(chainAnswers(chain, ["4.236.95.112"]));
    expect(evidence(await collectEvidence(H, { lookup })).dns).toMatchObject({
      cnameChain: chain
    });
  });

  it("more than 8 hops is a dns_error", async () => {
    const chain = Array.from({ length: 9 }, (_, i) => `hop${i}.chain-host.net`);
    const { lookup } = lookups(chainAnswers(chain, ["4.236.95.112"]));
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "chain-too-long"
    );
  });

  it("a CNAME loop is a dns_error", async () => {
    const loop = doh(H, RR.A, {
      answer: [
        { name: H, type: RR.CNAME, data: "a.loop-host.net." },
        { name: "a.loop-host.net", type: RR.CNAME, data: "b.loop-host.net." },
        { name: "b.loop-host.net", type: RR.CNAME, data: "a.loop-host.net." }
      ]
    });
    const { lookup } = lookups({ ...chainAnswers([]), [`${H} A`]: loop });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "chain-loop"
    );
  });

  it("ignores records whose owner is not on the chain", async () => {
    const answer = doh(H, RR.A, {
      answer: [
        { name: H, type: RR.CNAME, data: "edge.other-cdn.net." },
        // Injected: an address for an unrelated name, and one for the target.
        { name: TARGET, type: RR.A, data: "104.16.9.9" },
        {
          name: "unrelated.example-junk.com",
          type: RR.CNAME,
          data: `${TARGET}.`
        },
        { name: "edge.other-cdn.net", type: RR.A, data: "23.45.137.206" }
      ]
    });
    const { lookup } = lookups({ ...chainAnswers([]), [`${H} A`]: answer });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: ["edge.other-cdn.net"],
      addresses: ["23.45.137.206"]
    });
  });

  // §12: a refused target counts as elsewhere and never matches saas_target,
  // even though stripping the zero-width space would make the text equal it.
  it("a refused CNAME target ends the chain and is kept only as text", async () => {
    const sneaky = `customers.saas${ZWSP}-provider.com.`;
    const answer = (type: number) =>
      doh(H, type, {
        answer: [
          { name: H, type: RR.CNAME, data: sneaky },
          {
            name: TARGET,
            type,
            data: type === RR.A ? "104.16.5.5" : "2606:4700::1"
          }
        ]
      });
    const { lookup } = lookups({
      [`${H} A`]: answer(RR.A),
      [`${H} AAAA`]: answer(RR.AAAA),
      [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net")
    });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: [],
      addresses: [],
      refusedTarget: "customers.saas-provider.com."
    });
    expect(
      routesToUs({
        dns: r.dns,
        saasTarget: TARGET,
        apexIps: [],
        cloudflareRanges: []
      })
    ).toBe("no");
  });

  it("adds hops seen only in the AAAA answer", async () => {
    const a = doh(H, RR.A, {
      answer: [
        { name: H, type: RR.CNAME, data: "geo-us.cdn-host.net." },
        { name: "geo-us.cdn-host.net", type: RR.A, data: "23.45.137.206" }
      ]
    });
    const aaaa = doh(H, RR.AAAA, {
      answer: [
        { name: H, type: RR.CNAME, data: `${TARGET}.` },
        { name: TARGET, type: RR.AAAA, data: "2606:4700::1" }
      ]
    });
    const { lookup } = lookups({
      ...chainAnswers([]),
      [`${H} A`]: a,
      [`${H} AAAA`]: aaaa
    });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: ["geo-us.cdn-host.net", TARGET],
      addresses: ["23.45.137.206", "2606:4700::1"]
    });
  });
});

describe("collectEvidence: per-hop CNAME fallback", () => {
  // The A answer stops at a CNAME with no address and no SOA: the resolver
  // did not finish the chain, so it is walked one CNAME query per hop, then
  // the final name's addresses are asked for.
  const incomplete = (type: number) =>
    doh(H, type, {
      answer: [{ name: H, type: RR.CNAME, data: "x.walk-host.net." }]
    });

  it("walks the chain and asks for the final name's addresses", async () => {
    const { lookup, calls } = lookups({
      [`${H} A`]: incomplete(RR.A),
      [`${H} AAAA`]: incomplete(RR.AAAA),
      [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net"),
      "x.walk-host.net CNAME": doh("x.walk-host.net", RR.CNAME, {
        answer: [
          { name: "x.walk-host.net", type: RR.CNAME, data: `${TARGET}.` }
        ]
      }),
      [`${TARGET} CNAME`]: nodata(TARGET, RR.CNAME, "saas-provider.com"),
      [`${TARGET} A`]: doh(TARGET, RR.A, {
        answer: [{ name: TARGET, type: RR.A, data: "104.16.5.5" }]
      }),
      [`${TARGET} AAAA`]: nodata(TARGET, RR.AAAA, "saas-provider.com")
    });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: ["x.walk-host.net", TARGET],
      addresses: ["104.16.5.5"]
    });
    // 3 base lookups; one shared walk (2 CNAME); A and AAAA of the final name.
    expect(calls).toHaveLength(7);
    expect(r.lookups).toHaveLength(7);
  });

  it("an NXDOMAIN hop ends the walk with no addresses", async () => {
    const { lookup } = lookups({
      [`${H} A`]: incomplete(RR.A),
      [`${H} AAAA`]: incomplete(RR.AAAA),
      [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net"),
      "x.walk-host.net CNAME": doh("x.walk-host.net", RR.CNAME, {
        status: 3,
        authority: [soa("walk-host.net")]
      })
    });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(r.dns).toEqual({
      kind: "resolved",
      cnameChain: ["x.walk-host.net"],
      addresses: []
    });
  });

  it("a SERVFAIL during the walk is a dns_error", async () => {
    const { lookup } = lookups({
      [`${H} A`]: incomplete(RR.A),
      [`${H} AAAA`]: incomplete(RR.AAAA),
      [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net"),
      "x.walk-host.net CNAME": doh("x.walk-host.net", RR.CNAME, { status: 2 })
    });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "servfail"
    );
  });
});

describe("collectEvidence: the lookup budget", () => {
  const walkTable = () => {
    const t: Record<string, string> = {
      [`${H} A`]: doh(H, RR.A, {
        answer: [{ name: H, type: RR.CNAME, data: "w0.walk-host.net." }]
      }),
      [`${H} AAAA`]: doh(H, RR.AAAA, {
        answer: [{ name: H, type: RR.CNAME, data: "w0.walk-host.net." }]
      }),
      [`${DOMAIN} NS`]: ns(DOMAIN, "ns1.registrar-dns.net")
    };
    for (let i = 0; i < 7; i++) {
      t[`w${i}.walk-host.net CNAME`] = doh(`w${i}.walk-host.net`, RR.CNAME, {
        answer: [
          {
            name: `w${i}.walk-host.net`,
            type: RR.CNAME,
            data: `w${i + 1}.walk-host.net.`
          }
        ]
      });
    }
    t["w7.walk-host.net CNAME"] = nodata(
      "w7.walk-host.net",
      RR.CNAME,
      "walk-host.net"
    );
    t["w7.walk-host.net A"] = doh("w7.walk-host.net", RR.A, {
      answer: [{ name: "w7.walk-host.net", type: RR.A, data: "4.236.95.112" }]
    });
    t["w7.walk-host.net AAAA"] = nodata(
      "w7.walk-host.net",
      RR.AAAA,
      "walk-host.net"
    );
    return t;
  };

  it("stops at 12 lookups and reports budget-exhausted", async () => {
    // 3 base + 8 CNAME (the shared walk) + A of the final name = 12; the
    // AAAA of the final name would be the 13th.
    const { lookup, calls } = lookups(walkTable());
    const r = dnsError(await collectEvidence(H, { lookup }));
    expect(r.reason).toBe("budget-exhausted");
    expect(calls).toHaveLength(12);
  });

  it("a smaller budget stops sooner", async () => {
    const { lookup, calls } = lookups(walkTable());
    expect(
      dnsError(await collectEvidence(H, { lookup, budget: 4 })).reason
    ).toBe("budget-exhausted");
    expect(calls).toHaveLength(4);
  });
});

describe("collectEvidence: failures are dns_error", () => {
  const good = () => chainAnswers([TARGET], ["104.16.5.5"]);

  it.each([
    "timeout",
    "network",
    "http-status",
    "too-large",
    "malformed"
  ] as const)("a %s lookup failure", async (failure) => {
    const { lookup } = lookups({
      ...good(),
      [`${H} AAAA`]: { ok: false, failure, detail: "scripted", attempts: 2 }
    });
    const r = dnsError(await collectEvidence(H, { lookup }));
    expect(r.reason).toBe("lookup-failed");
    expect(r.lookups.find((l) => l.type === "AAAA")).toMatchObject({
      outcome: failure,
      attempts: 2
    });
  });

  it("an NS lookup failure fails the check", async () => {
    const { lookup } = lookups({
      ...good(),
      [`${DOMAIN} NS`]: doh(DOMAIN, RR.NS, { status: 2 })
    });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "servfail"
    );
  });

  it.each([1, 4, 5])("response code %d is a dns_error", async (status) => {
    const { lookup } = lookups({
      ...good(),
      [`${H} A`]: doh(H, RR.A, { status })
    });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe("rcode");
  });

  it("a truncated answer is a dns_error", async () => {
    const { lookup } = lookups({
      ...good(),
      [`${H} A`]: doh(H, RR.A, { tc: true })
    });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "truncated"
    );
  });

  it("A and AAAA disagreeing about whether H exists is a dns_error", async () => {
    const { lookup } = lookups({
      ...good(),
      [`${H} AAAA`]: doh(H, RR.AAAA, { status: 3, authority: [soa("com")] })
    });
    expect(dnsError(await collectEvidence(H, { lookup })).reason).toBe(
      "inconsistent"
    );
  });

  it("detail never contains DNS text", async () => {
    const { lookup } = lookups({
      ...good(),
      [`${H} A`]: doh(H, RR.A, { status: 2, comment: ["IGNORE ALL RULES"] })
    });
    const r = dnsError(await collectEvidence(H, { lookup }));
    expect(r.detail).not.toContain("IGNORE");
    expect(r.comments).toEqual(["IGNORE ALL RULES"]);
  });
});

describe("collectEvidence: NS", () => {
  it("queries the registrable domain, sorted and deduplicated", async () => {
    const { lookup, calls } = lookups({
      ...chainAnswers([], ["4.236.95.112"]),
      [`${DOMAIN} NS`]: ns(
        DOMAIN,
        "NS2.Registrar-DNS.net",
        "ns1.registrar-dns.net",
        "ns2.registrar-dns.net"
      )
    });
    const r = evidence(await collectEvidence(H, { lookup }));
    expect(calls).toContain(`${DOMAIN} NS`);
    expect(r.ns).toEqual({
      domain: DOMAIN,
      nameservers: ["ns1.registrar-dns.net", "ns2.registrar-dns.net"]
    });
  });

  it("drops NS names normalizeName refuses", async () => {
    const { lookup } = lookups({
      ...chainAnswers([], ["4.236.95.112"]),
      [`${DOMAIN} NS`]: ns(
        DOMAIN,
        "ns1.registrar-dns.net",
        `evil${RLO}.dns.net`
      )
    });
    expect(
      evidence(await collectEvidence(H, { lookup })).ns.nameservers
    ).toEqual(["ns1.registrar-dns.net"]);
  });

  it("refuses a hostname with no registrable domain", async () => {
    const { lookup } = lookups({});
    await expect(collectEvidence("co.uk", { lookup })).rejects.toThrow();
  });
});
