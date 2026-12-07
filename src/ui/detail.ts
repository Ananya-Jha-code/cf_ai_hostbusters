// The detail drawer's reading of stored checks (DESIGN §11-§13). Pure.
// Evidence and findings arrive as JSON the agent wrote; they are read
// defensively, and every string that came from DNS is sanitized again
// before it is shown (CLAUDE.md: DNS text is untrusted).
import type { CheckDiff } from "../core/check-diff";
import { sanitizeDnsText } from "../core/sanitize";

export interface ShownFinding {
  code: string;
  record: string | null;
  expected: string | null;
  observed: string | null;
  message: string;
}

const clean = (v: unknown): string | null =>
  typeof v === "string" ? sanitizeDnsText(v) : null;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function splitFindings(findings: unknown): {
  decisive: ShownFinding | null;
  supporting: ShownFinding[];
} {
  const out = {
    decisive: null as ShownFinding | null,
    supporting: [] as ShownFinding[]
  };
  if (!Array.isArray(findings)) return out;
  for (const f of findings) {
    if (!isRecord(f) || typeof f.code !== "string") continue;
    const shown: ShownFinding = {
      code: f.code,
      record: typeof f.record === "string" ? f.record : null,
      expected: clean(f.expected),
      observed: clean(f.observed),
      message: typeof f.message === "string" ? f.message : ""
    };
    if (f.decisive === true && out.decisive === null) out.decisive = shown;
    else out.supporting.push(shown);
  }
  return out;
}

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(clean).filter((s): s is string => s !== null) : [];

const joined = (v: string[], sep = ", ") =>
  v.length === 0 ? "none" : v.join(sep);

export function evidenceLines(
  outcome: "evidence" | "dns_error",
  evidence: unknown
): [string, string][] {
  if (!isRecord(evidence)) return [["DNS", "no evidence recorded"]];
  if (outcome === "dns_error") {
    const lines: [string, string][] = [
      ["DNS error", `${String(evidence.reason)}: ${String(evidence.detail)}`]
    ];
    for (const c of list(evidence.comments))
      lines.push(["Resolver comment", c]);
    return lines;
  }
  const dns = evidence.dns;
  const ns = isRecord(evidence.ns) ? evidence.ns : {};
  const lines: [string, string][] = [];
  if (isRecord(dns) && dns.kind === "nxdomain") {
    lines.push(["DNS", "NXDOMAIN: the name does not exist"]);
  } else if (isRecord(dns) && dns.kind === "resolved") {
    lines.push(["CNAME chain", joined(list(dns.cnameChain), " → ")]);
    lines.push(["Addresses", joined(list(dns.addresses))]);
    const refused = clean(dns.refusedTarget);
    if (refused !== null) lines.push(["Refused CNAME target", refused]);
  } else {
    return [["DNS", "no evidence recorded"]];
  }
  lines.push([
    `Nameservers (${clean(ns.domain) ?? "?"})`,
    joined(list(ns.nameservers))
  ]);
  return lines;
}

export function changeLines(changes: CheckDiff | null): string[] {
  if (changes === null) return [];
  const lines: string[] = [];
  const pair = (label: string, c?: { from: unknown; to: unknown }) => {
    if (c) lines.push(`${label} ${String(c.from)} → ${String(c.to)}`);
  };
  pair("outcome", changes.outcome);
  pair("class", changes.class);
  pair("routes to us", changes.routes_to_us);
  pair("rule", changes.rule);
  const findings = [
    ...changes.findings_added.map((c) => `+${c}`),
    ...changes.findings_removed.map((c) => `−${c}`)
  ];
  if (findings.length > 0) lines.push(`findings ${findings.join(" ")}`);
  const set = (label: string, s?: { added: string[]; removed: string[] }) => {
    if (!s) return;
    const parts = [
      ...list(s.added).map((a) => `+${a}`),
      ...list(s.removed).map((a) => `−${a}`)
    ];
    if (parts.length > 0) lines.push(`${label} ${parts.join(" ")}`);
  };
  set("addresses", changes.addresses);
  set("nameservers", changes.nameservers);
  return lines.length === 0 ? ["no change"] : lines;
}
