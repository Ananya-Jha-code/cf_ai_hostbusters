// Fixture DoH responses -> DnsEvidence, for the routing tests. Parsing goes
// through the real parser (src/dns/doh-json.ts). Building the evidence here
// is deliberately simple and synchronous; the real collector
// (src/dns/evidence.ts) has its own tests in tests/evidence.test.ts.
import { readFileSync } from "node:fs";
import type { DnsEvidence } from "../../src/core/routes";
import { normalizeName } from "../../src/core/hostname";
import {
  parseDohJson,
  RCODE,
  RR,
  type DohResponse
} from "../../src/dns/doh-json";

/** Parses a fixture against the question it records. */
export function loadDoh(name: string): DohResponse {
  const url = new URL(`../fixtures/doh/${name}`, import.meta.url);
  const text = readFileSync(url, "utf8");
  const question = (
    JSON.parse(text) as { Question: { name: string; type: number }[] }
  ).Question[0];
  const qname = normalizeName(question.name);
  if (!qname.ok) throw new Error(`${name}: bad Question name`);
  const parsed = parseDohJson(text, {
    name: qname.hostname,
    type: question.type
  });
  if (!parsed.ok) throw new Error(`${name}: ${parsed.detail}`);
  return parsed.response;
}

/** Combine responses for one hostname (e.g. its A and AAAA answers). */
export function evidenceFromFixtures(...names: string[]): DnsEvidence {
  let cnameChain: string[] = [];
  const addresses: string[] = [];

  for (const name of names) {
    const response = loadDoh(name);
    if (response.status === RCODE.NXDOMAIN) return { kind: "nxdomain" };
    if (response.status !== RCODE.NOERROR) {
      // SERVFAIL and others are a dns_error (§13), never routing evidence.
      throw new Error(`${name}: DNS status ${response.status} is not evidence`);
    }
    const chain = response.answer
      .filter((r) => r.type === RR.CNAME)
      .map((r) => {
        // Never fall back to `data`: a refused target must not match (§12).
        if (r.target === null) throw new Error(`${name}: refused CNAME target`);
        return r.target;
      });
    if (cnameChain.length === 0) cnameChain = chain;
    for (const r of response.answer) {
      if (r.type === RR.A || r.type === RR.AAAA) addresses.push(r.data);
    }
  }

  return { kind: "resolved", cnameChain, addresses };
}
