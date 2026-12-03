// Minimal DoH JSON -> DnsEvidence for tests only. The real DNS client
// (limits, cache, sanitizing, per-hop CNAME fallback) is Milestone 2.
import { readFileSync } from "node:fs";
import type { DnsEvidence } from "../../src/core/routes";

interface DohRecord {
  name: string;
  type: number;
  data: string;
}

interface DohResponse {
  Status: number;
  Answer?: DohRecord[];
}

const CNAME = 5;
const A = 1;
const AAAA = 28;

export function loadDoh(name: string): DohResponse {
  const url = new URL(`../fixtures/doh/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as DohResponse;
}

/** Combine responses for one hostname (e.g. its A and AAAA answers). */
export function evidenceFromFixtures(...names: string[]): DnsEvidence {
  let cnameChain: string[] = [];
  const addresses: string[] = [];

  for (const name of names) {
    const response = loadDoh(name);
    if (response.Status === 3) return { kind: "nxdomain" };
    if (response.Status !== 0) {
      // SERVFAIL and others are a dns_error (§13), never routing evidence.
      throw new Error(`${name}: DNS status ${response.Status} is not evidence`);
    }
    // A missing Answer means no records, not an error (§12).
    const answer = response.Answer ?? [];
    const chain = answer.filter((r) => r.type === CNAME).map((r) => r.data);
    if (cnameChain.length === 0) cnameChain = chain;
    for (const r of answer) {
      if (r.type === A || r.type === AAAA) addresses.push(r.data);
    }
  }

  return { kind: "resolved", cnameChain, addresses };
}
