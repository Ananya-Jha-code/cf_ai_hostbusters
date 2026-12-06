// IP address and CIDR matching for routing evidence (DESIGN §12). Pure.
// Addresses come from DNS answers, which are attacker controlled, so the
// parser is strict and returns null rather than guessing.

export interface Ip {
  version: 4 | 6;
  value: bigint;
}

export interface Cidr {
  version: 4 | 6;
  base: bigint;
  prefix: number;
}

const BITS = { 4: 32, 6: 128 } as const;

// One decimal octet, 0-255, no leading zero (ambiguous: some parsers read
// "010" as octal 8).
const OCTET = /^(0|[1-9][0-9]{0,2})$/;
const HEXTET = /^[0-9a-f]{1,4}$/;
const PREFIX = /^(0|[1-9][0-9]{0,2})$/;

/** ::ffff:0:0/96, the IPv4-mapped block. */
const MAPPED_PREFIX = 0xffffn << 32n;
const MAPPED_MASK = ~0xffffffffn & ((1n << 128n) - 1n);

export function parseIp(text: string): Ip | null {
  if (text.includes(":")) {
    const value = parseIpv6(text);
    if (value === null) return null;
    // IPv4-mapped IPv6 is the IPv4 address it carries.
    if ((value & MAPPED_MASK) === MAPPED_PREFIX) {
      return { version: 4, value: value & 0xffffffffn };
    }
    return { version: 6, value };
  }
  const value = parseIpv4(text);
  return value === null ? null : { version: 4, value };
}

function parseIpv4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!OCTET.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6(text: string): bigint | null {
  const lower = text.toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] === "" ? [] : halves[0].split(":");
  const tail =
    halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":")) : [];

  // An embedded IPv4 address may end the address and fills two groups.
  // "Ends" means the last group after any "::", so "1.2.3.4::" is refused.
  let ipv4Tail: bigint | null = null;
  const last =
    halves.length === 2 ? tail[tail.length - 1] : head[head.length - 1];
  if (last !== undefined && last.includes(".")) {
    ipv4Tail = parseIpv4(last);
    if (ipv4Tail === null) return null;
    if (tail.length > 0) tail.pop();
    else head.pop();
  }

  const explicit = head.length + tail.length + (ipv4Tail === null ? 0 : 2);
  if (halves.length === 2 ? explicit > 7 : explicit !== 8) return null;

  let value = 0n;
  const push = (group: string): boolean => {
    if (!HEXTET.test(group)) return false;
    value = (value << 16n) | BigInt(parseInt(group, 16));
    return true;
  };
  for (const group of head) if (!push(group)) return null;
  for (let i = explicit; i < 8; i++) value <<= 16n;
  for (const group of tail) if (!push(group)) return null;
  if (ipv4Tail !== null) value = (value << 32n) | ipv4Tail;
  return value;
}

/** A bare address is a single-address range. Throws on bad input. */
export function parseCidr(text: string): Cidr {
  const slash = text.indexOf("/");
  const addressText = slash === -1 ? text : text.slice(0, slash);
  const ip = parseIp(addressText);
  if (ip === null) throw new Error(`invalid CIDR address: ${text}`);

  // A mapped IPv6 range is the IPv4 range it carries.
  const fromMapped = ip.version === 4 && addressText.includes(":");
  let prefix: number = BITS[ip.version];
  if (slash !== -1) {
    const prefixText = text.slice(slash + 1);
    if (!PREFIX.test(prefixText)) {
      throw new Error(`invalid CIDR prefix: ${text}`);
    }
    prefix = Number(prefixText) - (fromMapped ? 96 : 0);
    if (prefix < 0 || prefix > BITS[ip.version]) {
      throw new Error(`invalid CIDR prefix: ${text}`);
    }
  }

  return {
    version: ip.version,
    base: ip.value & mask(ip.version, prefix),
    prefix
  };
}

export function inRanges(ip: Ip, ranges: readonly Cidr[]): boolean {
  return ranges.some(
    (r) =>
      r.version === ip.version &&
      (ip.value & mask(r.version, r.prefix)) === r.base
  );
}

/** Whether every address in `inner` is in `outer`. Never across families. */
export function contains(outer: Cidr, inner: Cidr): boolean {
  return (
    outer.version === inner.version &&
    outer.prefix <= inner.prefix &&
    (inner.base & mask(outer.version, outer.prefix)) === outer.base
  );
}

/** CIDR ranges either nest or are disjoint, so overlap is containment. */
export function overlaps(a: Cidr, b: Cidr): boolean {
  return contains(a, b) || contains(b, a);
}

// Never where public traffic lands (IANA special-purpose registries,
// RFC 6890 and later). Used to refuse such ranges in apex_ips (§12).
const RESERVED_V4 = [
  "0.0.0.0/8", // "this network"
  "10.0.0.0/8", // private (RFC 1918)
  "100.64.0.0/10", // carrier-grade NAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local
  "172.16.0.0/12", // private (RFC 1918)
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.88.99.0/24", // deprecated 6to4 relay anycast
  "192.168.0.0/16", // private (RFC 1918)
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4" // reserved, including 255.255.255.255
].map(parseCidr);

/** IPv6 outside global unicast is refused outright. */
const GLOBAL_UNICAST_V6 = parseCidr("2000::/3");
const RESERVED_V6 = [
  "2001::/23", // IETF protocol assignments, including Teredo
  "2001:db8::/32", // documentation
  "2002::/16", // 6to4
  "3fff::/20" // documentation
].map(parseCidr);

/** Whether any part of `range` is private, special-purpose or reserved. */
export function isReservedRange(range: Cidr): boolean {
  if (range.version === 6 && !contains(GLOBAL_UNICAST_V6, range)) return true;
  const reserved = range.version === 4 ? RESERVED_V4 : RESERVED_V6;
  return reserved.some((r) => overlaps(r, range));
}

function mask(version: 4 | 6, prefix: number): bigint {
  const bits = BigInt(BITS[version]);
  const all = (1n << bits) - 1n;
  return (all << (bits - BigInt(prefix))) & all;
}
