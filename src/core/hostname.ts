// DESIGN §12, "Hostname normalization". Pure.
//
// UTS #46 comes from the WHATWG URL parser (non-transitional processing),
// which Node and workerd both provide. The parser alone is too lenient for
// a hostname (it accepts ports, userinfo and IPv4 shorthand, and silently
// drops some invisible characters), so input is checked before it and the
// result is checked after it.

import { parseIp } from "./ip";
import { ICANN_RULES } from "./public-suffixes";

export type NameRefusal =
  | "empty"
  | "invalid-characters"
  | "idna-error"
  | "ip-literal"
  | "too-long"
  | "label-too-long"
  | "invalid-label";

export type HostnameRefusal =
  | NameRefusal
  | "wildcard"
  | "single-label"
  | "reserved-suffix"
  | "public-suffix";

export type Normalized<R> =
  | { ok: true; hostname: string }
  | { ok: false; reason: R };

/**
 * Control, zero-width, invisible and bidi characters, as inclusive
 * code point ranges. Refused, never dropped. Numbers rather than a regex so
 * the source has no invisible characters in it.
 */
const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls
  [0x007f, 0x009f], // DEL, C1 controls
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x061c, 0x061c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero-width space, ZWNJ, ZWJ, LRM, RLM
  [0x202a, 0x202e], // bidi embeddings and overrides
  [0x2060, 0x2064], // word joiner, invisible operators
  [0x2066, 0x206f], // bidi isolates, deprecated format characters
  [0xfeff, 0xfeff] // byte order mark
];

/** Shared with sanitizeDnsText, which strips what normalization refuses. */
export function isInvisibleCodePoint(cp: number): boolean {
  return INVISIBLE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

function hasInvisible(text: string): boolean {
  for (const ch of text) {
    if (isInvisibleCodePoint(ch.codePointAt(0) ?? 0)) return true;
  }
  return false;
}
/** URL syntax (port, userinfo, path, query, fragment, escapes, IPv6 brackets) and whitespace. */
const URL_SYNTAX = /[:@/\\?#%[\]\s]/;
const LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const MAX_NAME = 253;
const MAX_LABEL = 63;

/** DESIGN §12. Matched on the last label. */
const RESERVED_SUFFIXES = new Set([
  "test",
  "invalid",
  "example",
  "local",
  "internal",
  "localhost",
  "onion",
  "arpa"
]);

/**
 * Mechanics only: trim, UTS #46 to ASCII, lowercase, strip one trailing
 * dot, then length and label rules. Used for DNS evidence names, which are
 * compared, not accepted as inventory.
 */
export function normalizeName(text: string): Normalized<NameRefusal> {
  const trimmed = text.trim();
  if (trimmed === "") return refuse("empty");
  if (hasInvisible(trimmed) || URL_SYNTAX.test(trimmed)) {
    return refuse("invalid-characters");
  }

  let url: URL;
  try {
    url = new URL(`http://${trimmed}/`);
  } catch {
    return refuse("idna-error");
  }
  // Defence in depth: the checks above should make these impossible.
  if (url.port !== "" || url.username !== "" || url.pathname !== "/") {
    return refuse("invalid-characters");
  }

  const hostname = url.hostname.endsWith(".")
    ? url.hostname.slice(0, -1)
    : url.hostname;
  if (hostname === "") return refuse("empty");
  // The parser rewrites IPv4 shorthand (0x7f.1, 1.2.3) to an address.
  if (parseIp(hostname) !== null) return refuse("ip-literal");
  if (hostname.length > MAX_NAME) return refuse("too-long");

  for (const label of hostname.split(".")) {
    if (label.length > MAX_LABEL) return refuse("label-too-long");
    if (!LABEL.test(label)) return refuse("invalid-label");
  }
  return { ok: true, hostname };
}

/** For hostnames entering the inventory: mechanics plus the §12 refusals. */
export function normalizeHostname(text: string): Normalized<HostnameRefusal> {
  const trimmed = text.trim();
  if (trimmed.includes("*")) return refuse("wildcard");
  if (isIpLiteral(trimmed)) return refuse("ip-literal");

  const normalized = normalizeName(trimmed);
  if (!normalized.ok) return normalized;

  const labels = normalized.hostname.split(".");
  if (labels.length < 2) return refuse("single-label");
  if (RESERVED_SUFFIXES.has(labels[labels.length - 1])) {
    return refuse("reserved-suffix");
  }
  if (isPublicSuffix(normalized.hostname)) return refuse("public-suffix");
  return normalized;
}

function isIpLiteral(text: string): boolean {
  if (text.startsWith("[") && text.endsWith("]")) return true;
  const withoutDot = text.endsWith(".") ? text.slice(0, -1) : text;
  return parseIp(text) !== null || parseIp(withoutDot) !== null;
}

let cachedRules: Set<string> | null = null;

function loadRules(): Set<string> {
  cachedRules ??= new Set(ICANN_RULES.split("\n").filter((r) => r !== ""));
  return cachedRules;
}

/**
 * Whether an ASCII, lowercase name is itself a public suffix under the
 * ICANN section of the Public Suffix List (plain, `*.` and `!` rules).
 */
export function isPublicSuffix(asciiName: string): boolean {
  const rules = loadRules();
  if (rules.has(`!${asciiName}`)) return false;
  if (rules.has(asciiName)) return true;
  const dot = asciiName.indexOf(".");
  if (dot !== -1 && rules.has(`*.${asciiName.slice(dot + 1)}`)) return true;
  // The PSL's implicit "*" rule: every single label is a suffix.
  return dot === -1;
}

/**
 * The registrable domain of a normalized name: its public suffix (ICANN
 * section) plus one label. Null when the name is itself a public suffix.
 * Used for the NS lookup (§12, evidence 3). Follows the PSL algorithm: an
 * exception rule wins over everything, and its own name is the registrable
 * domain (for `!city.kawasaki.jp`, the suffix is `kawasaki.jp`); otherwise
 * the longest plain or wildcard match is the suffix.
 */
export function registrableDomain(asciiName: string): string | null {
  const rules = loadRules();
  const labels = asciiName.split(".");
  const suffix = (i: number) => labels.slice(i).join(".");

  for (let i = 0; i < labels.length; i++) {
    if (rules.has(`!${suffix(i)}`)) return suffix(i);
  }
  // Longest first. The last label always matches (the implicit "*" rule).
  for (let i = 0; i < labels.length; i++) {
    const s = suffix(i);
    const last = i === labels.length - 1;
    if (last || rules.has(s) || rules.has(`*.${suffix(i + 1)}`)) {
      return i === 0 ? null : suffix(i - 1);
    }
  }
  return null; // unreachable
}

function refuse<R>(reason: R): { ok: false; reason: R } {
  return { ok: false, reason };
}
