// DESIGN §12, evidence 1 to 3, for hostname H: A and AAAA of H (the CNAME
// chain comes from their answers), and NS of H's registrable domain. The
// chain is followed by owner name, so records for names not on the chain
// are ignored. Per-hop CNAME queries are the fallback only when an answer
// stops at a CNAME with no address and no SOA. Every lookup counts toward
// the per-check budget.
//
// §13: a DNS failure never produces a class. Anything that leaves the
// evidence incomplete or untrustworthy is a dns_error: a failed lookup,
// SERVFAIL or another error code, a truncated answer, a chain over 8 hops
// or with a loop, A and AAAA disagreeing about whether H exists, or the
// budget running out. That includes the NS lookup.

import { CNAME_MAX_HOPS, DOH_LOOKUPS_PER_CHECK } from "../config/limits";
import { registrableDomain } from "../core/hostname";
import type { DnsEvidence } from "../core/routes";
import type { LookupResult } from "./client";
import { RCODE, RR, type DohRecord, type DohResponse } from "./doh-json";

export interface LookupLog {
  name: string;
  type: string;
  /** NOERROR, NXDOMAIN, SERVFAIL, RCODE n, or the lookup failure. */
  outcome: string;
  attempts: number;
}

export interface NsEvidence {
  /** The registrable domain of H. */
  domain: string;
  /** Normalized, sorted, unique. Names normalizeName refuses are dropped. */
  nameservers: string[];
}

export type DnsErrorReason =
  | "lookup-failed"
  | "servfail"
  | "rcode"
  | "truncated"
  | "chain-too-long"
  | "chain-loop"
  | "inconsistent"
  | "budget-exhausted";

export type CollectResult =
  | { kind: "evidence"; dns: DnsEvidence; ns: NsEvidence; lookups: LookupLog[] }
  | {
      kind: "dns_error";
      reason: DnsErrorReason;
      /** Built from our own names and codes only, never from DNS text. */
      detail: string;
      /** Sanitized `Comment` text of the failing response, if any. */
      comments: string[];
      lookups: LookupLog[];
    };

export interface CollectDeps {
  lookup(name: string, type: number): Promise<LookupResult>;
  /** Defaults to DOH_LOOKUPS_PER_CHECK. */
  budget?: number;
}

const TYPE_NAME: Record<number, string> = {
  [RR.A]: "A",
  [RR.AAAA]: "AAAA",
  [RR.CNAME]: "CNAME",
  [RR.NS]: "NS"
};

class DnsFailure extends Error {
  constructor(
    readonly reason: DnsErrorReason,
    readonly detail: string,
    readonly comments: string[] = []
  ) {
    super(detail);
  }
}

/** The chain as followed so far, shared by the answer and the walk. */
interface Chain {
  hops: string[];
  seen: Set<string>;
}

interface Followed {
  /** Where the chain ends; null when it ends at a refused target. */
  final: string | null;
  refused?: string;
}

interface Family {
  type: number;
  response: DohResponse;
  chain: Chain;
  followed: Followed;
  addresses: string[];
}

/** `hostname` must be a normalized inventory hostname. */
export async function collectEvidence(
  hostname: string,
  deps: CollectDeps
): Promise<CollectResult> {
  const domain = registrableDomain(hostname);
  if (domain === null) throw new Error("hostname has no registrable domain");

  const budget = deps.budget ?? DOH_LOOKUPS_PER_CHECK;
  let used = 0;
  const lookups: LookupLog[] = [];

  async function ask(name: string, type: number): Promise<DohResponse> {
    const typeName = TYPE_NAME[type];
    if (used >= budget) {
      throw new DnsFailure(
        "budget-exhausted",
        `more than ${budget} lookups needed`
      );
    }
    used++;
    const result = await deps.lookup(name, type);
    if (!result.ok) {
      lookups.push({
        name,
        type: typeName,
        outcome: result.failure,
        attempts: result.attempts
      });
      throw new DnsFailure(
        "lookup-failed",
        `${name} ${typeName}: ${result.failure}`
      );
    }
    const { response } = result;
    lookups.push({
      name,
      type: typeName,
      outcome: rcodeName(response.status),
      attempts: result.attempts
    });
    if (response.truncated) {
      throw new DnsFailure(
        "truncated",
        `${name} ${typeName}: truncated answer`
      );
    }
    if (
      response.status === RCODE.NOERROR ||
      response.status === RCODE.NXDOMAIN
    ) {
      return response;
    }
    const reason = response.status === RCODE.SERVFAIL ? "servfail" : "rcode";
    throw new DnsFailure(
      reason,
      `${name} ${typeName}: ${rcodeName(response.status)}`,
      response.comments
    );
  }

  try {
    // The three base lookups run together; failures are reported in a
    // fixed order (A, AAAA, NS) so the result does not depend on timing.
    const settled = await Promise.allSettled([
      ask(hostname, RR.A),
      ask(hostname, RR.AAAA),
      ask(domain, RR.NS)
    ]);
    for (const s of settled) if (s.status === "rejected") throw s.reason;
    const [a, aaaa, nsResponse] = settled.map(
      (s) => (s as PromiseFulfilledResult<DohResponse>).value
    );

    const families = [
      family(hostname, RR.A, a),
      family(hostname, RR.AAAA, aaaa)
    ];
    const ns = nameservers(domain, nsResponse);

    const exists = families.map(
      (f) =>
        !(
          f.response.status === RCODE.NXDOMAIN &&
          f.chain.hops.length === 0 &&
          f.followed.refused === undefined
        )
    );
    if (exists[0] !== exists[1]) {
      throw new DnsFailure(
        "inconsistent",
        `${hostname}: A and AAAA disagree on whether it exists`
      );
    }
    if (!exists[0])
      return { kind: "evidence", dns: { kind: "nxdomain" }, ns, lookups };

    await completeChains(families, ask);

    const hops = [...families[0].chain.hops];
    for (const hop of families[1].chain.hops)
      if (!hops.includes(hop)) hops.push(hop);
    const refused =
      families[0].followed.refused ?? families[1].followed.refused;
    const dns: DnsEvidence = {
      kind: "resolved",
      cnameChain: hops,
      addresses: [...families[0].addresses, ...families[1].addresses],
      ...(refused !== undefined ? { refusedTarget: refused } : {})
    };
    return { kind: "evidence", dns, ns, lookups };
  } catch (e) {
    if (!(e instanceof DnsFailure)) throw e;
    return {
      kind: "dns_error",
      reason: e.reason,
      detail: e.detail,
      comments: e.comments,
      lookups
    };
  }
}

function family(hostname: string, type: number, response: DohResponse): Family {
  const chain: Chain = { hops: [], seen: new Set([hostname]) };
  const followed = follow(hostname, response.answer, chain);
  return {
    type,
    response,
    chain,
    followed,
    addresses: addressesOf(followed, response.answer, type)
  };
}

/**
 * §12 fallback: an answer that stops at a CNAME with no address and no SOA
 * was not finished by the resolver. The chain is the same for both
 * families, so it is walked once, one CNAME query per hop, then each
 * unfinished family asks for the final name's addresses.
 */
async function completeChains(
  families: Family[],
  ask: (name: string, type: number) => Promise<DohResponse>
): Promise<void> {
  const unfinished = families.filter(isUnfinished);
  if (unfinished.length === 0) return;

  const chain = unfinished[0].chain;
  let current = unfinished[0].followed.final as string;
  let ended = false; // the walk reached a name that does not exist, or a refused one
  let refused: string | undefined;

  for (;;) {
    const response = await ask(current, RR.CNAME);
    if (response.status === RCODE.NXDOMAIN) {
      ended = true;
      break;
    }
    const record = response.answer.find(
      (r) => r.type === RR.CNAME && r.name === current
    );
    if (record === undefined) break;
    if (record.target === null) {
      refused = record.data;
      ended = true;
      break;
    }
    addHop(chain, record.target);
    current = record.target;
  }

  for (const f of unfinished) {
    f.chain = chain;
    if (ended) {
      f.followed =
        refused !== undefined ? { final: null, refused } : { final: current };
      f.addresses = [];
      continue;
    }
    const response = await ask(current, f.type);
    f.followed = follow(current, response.answer, chain);
    f.addresses = addressesOf(f.followed, response.answer, f.type);
  }
}

function isUnfinished(f: Family): boolean {
  return (
    f.response.status === RCODE.NOERROR &&
    f.chain.hops.length > 0 &&
    f.followed.final !== null &&
    f.addresses.length === 0 &&
    !f.response.authority.some((r) => r.type === RR.SOA)
  );
}

/** Follows CNAME records by owner name from `start`, adding hops to `chain`. */
function follow(start: string, answer: DohRecord[], chain: Chain): Followed {
  let current = start;
  for (;;) {
    const record = answer.find(
      (r) => r.type === RR.CNAME && r.name === current
    );
    if (record === undefined) return { final: current };
    // §12: a refused target counts as elsewhere. It ends the chain and is
    // kept only as sanitized text, so it can never match saas_target.
    if (record.target === null) return { final: null, refused: record.data };
    addHop(chain, record.target);
    current = record.target;
  }
}

function addHop(chain: Chain, target: string): void {
  if (chain.seen.has(target)) {
    throw new DnsFailure("chain-loop", "the CNAME chain loops");
  }
  if (chain.hops.length >= CNAME_MAX_HOPS) {
    throw new DnsFailure(
      "chain-too-long",
      `the CNAME chain is over ${CNAME_MAX_HOPS} hops`
    );
  }
  chain.seen.add(target);
  chain.hops.push(target);
}

/** Addresses of the chain's final name only; others are ignored. */
function addressesOf(
  followed: Followed,
  answer: DohRecord[],
  type: number
): string[] {
  if (followed.final === null) return [];
  return answer
    .filter((r) => r.type === type && r.name === followed.final)
    .map((r) => r.data);
}

function nameservers(domain: string, response: DohResponse): NsEvidence {
  const names = new Set<string>();
  if (response.status === RCODE.NOERROR) {
    for (const r of response.answer) {
      if (r.type === RR.NS && r.name === domain && r.target !== null)
        names.add(r.target);
    }
  }
  return { domain, nameservers: [...names].sort() };
}

function rcodeName(status: number): string {
  switch (status) {
    case RCODE.NOERROR:
      return "NOERROR";
    case RCODE.SERVFAIL:
      return "SERVFAIL";
    case RCODE.NXDOMAIN:
      return "NXDOMAIN";
    default:
      return `RCODE ${status}`;
  }
}
