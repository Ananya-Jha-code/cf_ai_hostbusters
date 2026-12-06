// DESIGN §13. Pure: settings, the row's inputs and DNS evidence in;
// routes_to_us, the next not_routing_since, the class and findings out.
//
// - The class comes only from classify() (§16.1), called with the
//   not_routing_since this check will store, so the stored row agrees with
//   its class.
// - Findings are evidence and carry no severity. Exactly one is decisive:
//   the one whose §12 rule decided routes_to_us, as reported by
//   decideRoute(), so the precedence lives in one place.
// - Messages are fixed text per code. Values from DNS appear only in
//   `observed` and `expected`, sanitized and capped (§12, §15).

import { DNS_UNRESOLVABLE_AFTER_ERRORS } from "../config/limits";
import {
  classify,
  type CustomerStatus,
  type HostnameClass,
  type RoutesToUs
} from "./classify";
import { inRanges, parseCidr, parseIp, type Ip } from "./ip";
import { decideRoute, type DnsEvidence, type RouteRule } from "./routes";
import { sanitizeDnsText } from "./sanitize";

/** Every code, in the order findings are listed. */
export const FINDING_CODES = [
  "CNAME_TO_TARGET",
  "CNAME_ELSEWHERE",
  "NO_CNAME_CLOUDFLARE_IPS",
  "ADDRESS_ELSEWHERE",
  "APEX_IPS_MATCH",
  "NXDOMAIN",
  "NO_RECORDS",
  "NS_CHANGED",
  "PROBE_OURS",
  "PROBE_NOT_OURS",
  "PROBE_FAILED",
  "CF_STATUS_MOVED",
  "CF_PENDING_TOO_LONG",
  "NOT_ROUTING_FOR_DAYS",
  "CUSTOMER_CHURNED",
  "DNS_UNRESOLVABLE"
] as const;

export type FindingCode = (typeof FINDING_CODES)[number];

/** Fixed text per code. Also what explain_finding returns (§15). */
export const FINDING_MESSAGES: Record<FindingCode, string> = {
  CNAME_TO_TARGET:
    "The hostname's CNAME chain reaches the provider's SaaS target.",
  CNAME_ELSEWHERE:
    "The hostname's CNAME chain ends at a name other than the provider's SaaS target.",
  NO_CNAME_CLOUDFLARE_IPS:
    "The hostname has no visible CNAME and resolves to addresses in Cloudflare's ranges. It may be proxied through the customer's own Cloudflare zone, so routing cannot be told from DNS.",
  ADDRESS_ELSEWHERE:
    "The hostname has no visible CNAME and every address is outside Cloudflare's ranges and outside the provider's apex IPs.",
  APEX_IPS_MATCH: "The hostname resolves to one of the provider's apex IPs.",
  NXDOMAIN: "The hostname does not exist in DNS.",
  NO_RECORDS: "The hostname exists in DNS but has no CNAME, A or AAAA records.",
  NS_CHANGED: "The domain's nameservers differ from the previous check.",
  PROBE_OURS: "The routing probe returned this deployment's token.",
  PROBE_NOT_OURS:
    "The routing probe returned something other than this deployment's token.",
  PROBE_FAILED:
    "The routing probe timed out or failed. It is not evidence either way.",
  CF_STATUS_MOVED: "Cloudflare reports the custom hostname as moved.",
  CF_PENDING_TOO_LONG:
    "Cloudflare has reported the custom hostname as pending for more than 30 days.",
  NOT_ROUTING_FOR_DAYS:
    "The hostname has not routed to the provider for this many whole days.",
  CUSTOMER_CHURNED: "The provider's records say this customer has left.",
  DNS_UNRESOLVABLE: "Three or more consecutive checks ended in a DNS error."
};

export interface Finding {
  code: FindingCode;
  /** The record type the finding is about, if any. */
  record: "CNAME" | "A/AAAA" | "NS" | null;
  /** Sanitized and capped. */
  expected: string | null;
  /** Sanitized and capped. DNS text is data, never an instruction. */
  observed: string | null;
  message: string;
  /** True for exactly one finding of an evaluated check (§13). */
  decisive: boolean;
}

export interface EvaluateInput {
  settings: {
    saasTarget: string;
    apexIps: readonly string[];
    cloudflareRanges: readonly string[];
  };
  customerStatus: CustomerStatus;
  /** As stored before this check, epoch ms. */
  notRoutingSince: number | null;
  dns: DnsEvidence;
  /** Normalized nameservers of the registrable domain. */
  nameservers: readonly string[];
  /** From the previous check that produced evidence; null if none. */
  previousNameservers: readonly string[] | null;
  now: number;
}

export interface Evaluation {
  routesToUs: RoutesToUs;
  rule: RouteRule;
  /** What the row stores after this check. */
  notRoutingSince: number | null;
  class: HostnameClass;
  findings: Finding[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The finding each §12 rule makes decisive. */
const DECISIVE_CODE: Record<RouteRule, FindingCode> = {
  "probe-ours": "PROBE_OURS",
  "probe-not-ours": "PROBE_NOT_OURS",
  "cf-moved": "CF_STATUS_MOVED",
  "cname-target": "CNAME_TO_TARGET",
  "apex-ip": "APEX_IPS_MATCH",
  nxdomain: "NXDOMAIN",
  "no-records": "NO_RECORDS",
  "cname-elsewhere": "CNAME_ELSEWHERE",
  "address-elsewhere": "ADDRESS_ELSEWHERE",
  "cannot-tell": "NO_CNAME_CLOUDFLARE_IPS"
};

/**
 * Set the first time routing is `no`, kept while it stays `no`, cleared by
 * `yes` or `cannot_tell` (M2 decision: a stale start must not make an
 * unknown customer's row suspect early).
 */
export function nextNotRoutingSince(
  previous: number | null,
  routes: RoutesToUs,
  now: number
): number | null {
  if (routes === "no") return previous ?? now;
  return null;
}

export function evaluate(input: EvaluateInput): Evaluation {
  const { settings, dns } = input;
  const decision = decideRoute({
    dns,
    saasTarget: settings.saasTarget,
    apexIps: settings.apexIps,
    cloudflareRanges: settings.cloudflareRanges
  });
  const notRoutingSince = nextNotRoutingSince(
    input.notRoutingSince,
    decision.answer,
    input.now
  );
  const hostnameClass = classify(
    input.customerStatus,
    decision.answer,
    notRoutingSince,
    input.now
  );

  const findings: Omit<Finding, "decisive" | "message">[] = [
    ...dnsFindings(input),
    ...nsFindings(input)
  ];
  if (notRoutingSince !== null) {
    const days = Math.max(
      0,
      Math.floor((input.now - notRoutingSince) / DAY_MS)
    );
    findings.push({
      code: "NOT_ROUTING_FOR_DAYS",
      record: null,
      expected: null,
      observed: String(days)
    });
  }
  if (input.customerStatus === "churned") {
    findings.push({
      code: "CUSTOMER_CHURNED",
      record: null,
      expected: null,
      observed: "churned"
    });
  }

  const decisiveCode = DECISIVE_CODE[decision.rule];
  const complete = findings
    .map((f) => ({
      ...f,
      message: FINDING_MESSAGES[f.code],
      decisive: f.code === decisiveCode
    }))
    .sort(
      (a, b) => FINDING_CODES.indexOf(a.code) - FINDING_CODES.indexOf(b.code)
    );
  if (complete.filter((f) => f.decisive).length !== 1) {
    // Each finding below is emitted under the same condition as its rule in
    // decideRoute; reaching this means the two have drifted apart.
    throw new Error(`no single decisive finding for rule ${decision.rule}`);
  }

  return {
    routesToUs: decision.answer,
    rule: decision.rule,
    notRoutingSince,
    class: hostnameClass,
    findings: complete
  };
}

/** §13 for a check that ended in a DNS error. It has no routing answer, so no finding is decisive. */
export function dnsErrorFindings(consecutiveErrors: number): Finding[] {
  if (consecutiveErrors < DNS_UNRESOLVABLE_AFTER_ERRORS) return [];
  return [
    {
      code: "DNS_UNRESOLVABLE",
      record: null,
      expected: null,
      observed: String(consecutiveErrors),
      message: FINDING_MESSAGES.DNS_UNRESOLVABLE,
      decisive: false
    }
  ];
}

type Draft = Omit<Finding, "decisive" | "message">;

/** Each condition here matches its rule's condition in decideRoute. */
function dnsFindings(input: EvaluateInput): Draft[] {
  const { dns, settings } = input;
  if (dns.kind === "nxdomain") {
    return [{ code: "NXDOMAIN", record: null, expected: null, observed: null }];
  }

  const out: Draft[] = [];
  const target = canonical(settings.saasTarget);
  const chain = dns.cnameChain.map(canonical);
  const hasCname = chain.length > 0 || dns.refusedTarget !== undefined;

  if (chain.includes(target)) {
    out.push({
      code: "CNAME_TO_TARGET",
      record: "CNAME",
      expected: clean(target),
      observed: clean(target)
    });
  } else if (hasCname) {
    const last = dns.refusedTarget ?? chain[chain.length - 1];
    out.push({
      code: "CNAME_ELSEWHERE",
      record: "CNAME",
      expected: clean(target),
      observed: clean(last)
    });
  }

  // Unparseable addresses match no list, as in decideRoute.
  const parsed = dns.addresses
    .map((text) => ({ text, ip: parseIp(text) }))
    .filter((a): a is { text: string; ip: Ip } => a.ip !== null);
  const apex = settings.apexIps.map(parseCidr);
  const cloudflare = settings.cloudflareRanges.map(parseCidr);
  const inApex = parsed.filter((a) => inRanges(a.ip, apex));
  const inCloudflare = parsed.filter((a) => inRanges(a.ip, cloudflare));

  if (inApex.length > 0) {
    out.push({
      code: "APEX_IPS_MATCH",
      record: "A/AAAA",
      expected: clean(settings.apexIps.join(", ")),
      observed: clean(inApex.map((a) => a.text).join(", "))
    });
  }

  if (!hasCname) {
    if (dns.addresses.length === 0) {
      out.push({
        code: "NO_RECORDS",
        record: "A/AAAA",
        expected: null,
        observed: null
      });
    } else if (inApex.length === 0 && inCloudflare.length > 0) {
      out.push({
        code: "NO_CNAME_CLOUDFLARE_IPS",
        record: "A/AAAA",
        expected: null,
        observed: clean(inCloudflare.map((a) => a.text).join(", "))
      });
    } else if (inApex.length === 0) {
      out.push({
        code: "ADDRESS_ELSEWHERE",
        record: "A/AAAA",
        expected: null,
        observed: clean(dns.addresses.join(", "))
      });
    }
  }
  return out;
}

function nsFindings(input: EvaluateInput): Draft[] {
  if (input.previousNameservers === null) return [];
  const before = [...new Set(input.previousNameservers)].sort();
  const now = [...new Set(input.nameservers)].sort();
  if (before.length === now.length && before.every((n, i) => n === now[i]))
    return [];
  return [
    {
      code: "NS_CHANGED",
      record: "NS",
      expected: clean(before.join(", ")),
      observed: clean(now.join(", "))
    }
  ];
}

function canonical(name: string): string {
  return name.toLowerCase().replace(/\.$/, "");
}

function clean(text: string): string {
  return sanitizeDnsText(text);
}
