// DESIGN §12, "Deriving routes_to_us". Pure: evidence in, answer out. The
// rules are checked in the order of the numbered list in §12.

import type { RoutesToUs } from "./classify";
import { inRanges, parseCidr, parseIp, type Ip } from "./ip";

/**
 * DNS evidence for one hostname. SERVFAIL and other DNS errors are not
 * representable: a DNS error never produces a class (§13).
 */
export type DnsEvidence =
  | { kind: "nxdomain" }
  | {
      kind: "resolved";
      /** CNAME targets in chain order; empty when there is no CNAME. */
      cnameChain: string[];
      /** A and AAAA answers. */
      addresses: string[];
      /**
       * A CNAME target normalizeName refused, sanitized, where it ended the
       * chain. For showing only: it is not in cnameChain, so it can never
       * match saas_target, and with no address after it the answer is "no"
       * (rule 5b or 5c).
       */
      refusedTarget?: string;
    };

/** `failed` is no evidence (`PROBE_FAILED`, §13). */
export type ProbeResult = "ours" | "not_ours" | "failed";

export interface RoutingInput {
  dns: DnsEvidence;
  /** `cloudflare` adapter only. */
  probe?: ProbeResult;
  /** Cloudflare's custom hostname `status`; `cloudflare` adapter only. */
  cloudflareStatus?: string;
  saasTarget: string;
  /** Addresses or CIDR ranges. */
  apexIps: readonly string[];
  /** CIDR ranges. */
  cloudflareRanges: readonly string[];
}

export function routesToUs(input: RoutingInput): RoutesToUs {
  const { dns } = input;

  // 1. The routing probe is direct evidence of where traffic lands.
  if (input.probe === "ours") return "yes";
  if (input.probe === "not_ours") return "no";

  // 2. Cloudflare itself says the hostname no longer points at us.
  if (input.cloudflareStatus === "moved") return "no";

  if (dns.kind === "nxdomain") return "no"; // 5a, see below

  const chain = dns.cnameChain.map(canonicalName);
  // Unparseable addresses are untrusted DNS text; they match no list and
  // so count as "outside both lists" below.
  const addresses = dns.addresses
    .map(parseIp)
    .filter((ip): ip is Ip => ip !== null);

  // 3. Any hop of the CNAME chain is the provider's target.
  if (chain.includes(canonicalName(input.saasTarget))) return "yes";

  // 4. Any address is one of the provider's apex IPs. Checked before the
  // "CNAME ends elsewhere" rule: addresses show where traffic lands.
  const apex = input.apexIps.map(parseCidr);
  if (addresses.some((ip) => inRanges(ip, apex))) return "yes";

  // 5. No. (5a, NXDOMAIN, is checked above: it has no chain or addresses,
  // so rules 3 and 4 cannot apply to it.)
  // 5b. The name exists but has no CNAME, A or AAAA records.
  if (chain.length === 0 && dns.addresses.length === 0) return "no";
  // 5c. The CNAME chain ends at a name other than the target.
  if (chain.length > 0) return "no";
  // 5d. Every address is outside Cloudflare's ranges (and, after rule 4,
  // outside apex_ips).
  const cloudflare = input.cloudflareRanges.map(parseCidr);
  if (!addresses.some((ip) => inRanges(ip, cloudflare))) return "no";

  // 6. No visible CNAME, at least one Cloudflare address, none of ours:
  // the hostname may be proxied through the customer's own zone.
  return "cannot_tell";
}

/** Lowercase, no trailing dot. Full UTS #46 normalization is at the edge. */
function canonicalName(name: string): string {
  return name.toLowerCase().replace(/\.$/, "");
}
