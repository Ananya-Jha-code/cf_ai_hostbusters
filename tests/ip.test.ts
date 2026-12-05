import { describe, expect, it } from "vitest";
import {
  contains,
  inRanges,
  isReservedRange,
  overlaps,
  parseCidr,
  parseIp,
  type Ip
} from "../src/core/ip";

function ip(text: string): Ip {
  const parsed = parseIp(text);
  if (parsed === null) throw new Error(`test setup: bad ip ${text}`);
  return parsed;
}

describe("parseIp: IPv4", () => {
  it("parses dotted quads", () => {
    expect(parseIp("104.16.132.229")).toEqual({
      version: 4,
      value: 0x681084e5n
    });
    expect(parseIp("0.0.0.0")).toEqual({ version: 4, value: 0n });
    expect(parseIp("255.255.255.255")).toEqual({
      version: 4,
      value: 0xffffffffn
    });
  });

  // Leading zeros are ambiguous (some parsers read them as octal).
  it("rejects leading-zero octets", () => {
    expect(parseIp("01.2.3.4")).toBeNull();
    expect(parseIp("1.2.3.04")).toBeNull();
    expect(parseIp("1.2.3.00")).toBeNull();
    expect(parseIp("010.0.0.1")).toBeNull();
  });

  it("rejects malformed addresses", () => {
    for (const bad of [
      "256.1.1.1",
      "1.2.3",
      "1.2.3.4.5",
      " 1.2.3.4",
      "1.2.3.4 ",
      "1.2.3.-4",
      "1.2.3.0x4",
      "",
      "a.b.c.d"
    ]) {
      expect(parseIp(bad), bad).toBeNull();
    }
  });
});

describe("parseIp: IPv6", () => {
  it("expands :: compression", () => {
    expect(parseIp("2606:4700::6810:85e5")).toEqual(
      parseIp("2606:4700:0:0:0:0:6810:85e5")
    );
    expect(parseIp("::")).toEqual({ version: 6, value: 0n });
    expect(parseIp("::1")).toEqual({ version: 6, value: 1n });
    expect(parseIp("2606:4700::")).toEqual({
      version: 6,
      value: 0x2606_4700n << 96n
    });
  });

  it("is case-insensitive", () => {
    expect(parseIp("2606:4700::6810:85E5")).toEqual(
      parseIp("2606:4700::6810:85e5")
    );
  });

  it("rejects malformed addresses", () => {
    for (const bad of [
      "1::2::3",
      "12345::",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      "fe80::1%eth0",
      ":1:2:3:4:5:6:7",
      "g::1",
      "1.2.3.4::",
      "1.2.3.4::1",
      ":::"
    ]) {
      expect(parseIp(bad), bad).toBeNull();
    }
  });
});

describe("parseIp: IPv4-mapped IPv6", () => {
  it("treats ::ffff:a.b.c.d as the IPv4 address", () => {
    expect(parseIp("::ffff:104.16.132.229")).toEqual(parseIp("104.16.132.229"));
  });

  it("treats the hex form ::ffff:6810:84e5 as the IPv4 address", () => {
    expect(parseIp("::ffff:6810:84e5")).toEqual(parseIp("104.16.132.229"));
  });

  it("rejects leading zeros in the embedded IPv4 part", () => {
    expect(parseIp("::ffff:104.16.132.09")).toBeNull();
  });

  it("does not treat other embedded-IPv4 forms as IPv4", () => {
    expect(parseIp("::104.16.132.229")?.version).toBe(6);
    expect(parseIp("64:ff9b::104.16.132.229")?.version).toBe(6);
  });
});

describe("parseCidr", () => {
  it("parses bare addresses as single-address ranges", () => {
    expect(parseCidr("4.236.95.112")).toEqual({
      version: 4,
      base: 0x04ec5f70n,
      prefix: 32
    });
    expect(parseCidr("::1")).toEqual({ version: 6, base: 1n, prefix: 128 });
  });

  it("rejects bad prefixes and addresses", () => {
    for (const bad of [
      "104.16.0.0/33",
      "2606:4700::/129",
      "104.16.0.0/013",
      "104.16.0.0/",
      "104.16.0.0/-1",
      "01.16.0.0/13",
      "nonsense"
    ]) {
      expect(() => parseCidr(bad), bad).toThrow();
    }
  });

  it("maps an IPv4-mapped IPv6 range to IPv4", () => {
    expect(parseCidr("::ffff:104.16.0.0/109")).toEqual(
      parseCidr("104.16.0.0/13")
    );
  });
});

describe("inRanges", () => {
  const cloudflare = () => ["104.16.0.0/13", "2606:4700::/32"].map(parseCidr);

  it("matches IPv4 inside and at the edges of a /13", () => {
    expect(inRanges(ip("104.16.132.229"), cloudflare())).toBe(true);
    expect(inRanges(ip("104.16.0.0"), cloudflare())).toBe(true);
    expect(inRanges(ip("104.23.255.255"), cloudflare())).toBe(true);
    expect(inRanges(ip("104.24.0.0"), cloudflare())).toBe(false);
    expect(inRanges(ip("104.15.255.255"), cloudflare())).toBe(false);
  });

  it("matches IPv6 inside a /32", () => {
    expect(inRanges(ip("2606:4700::6810:85e5"), cloudflare())).toBe(true);
    expect(inRanges(ip("2606:4701::1"), cloudflare())).toBe(false);
  });

  it("matches an IPv4-mapped address against IPv4 ranges", () => {
    expect(inRanges(ip("::ffff:104.16.1.1"), cloudflare())).toBe(true);
  });

  it("never matches across address families", () => {
    expect(inRanges(ip("::"), [parseCidr("0.0.0.0/0")])).toBe(false);
    expect(inRanges(ip("1.2.3.4"), [parseCidr("::/0")])).toBe(false);
    expect(inRanges(ip("1.2.3.4"), [parseCidr("0.0.0.0/0")])).toBe(true);
  });

  it("matches a bare address exactly", () => {
    const apex = [parseCidr("4.236.95.112")];
    expect(inRanges(ip("4.236.95.112"), apex)).toBe(true);
    expect(inRanges(ip("4.236.95.113"), apex)).toBe(false);
  });

  it("is false for an empty range list", () => {
    expect(inRanges(ip("1.2.3.4"), [])).toBe(false);
  });
});

describe("contains and overlaps", () => {
  const c = parseCidr;

  it("a range contains itself and narrower ranges inside it", () => {
    expect(contains(c("10.0.0.0/8"), c("10.0.0.0/8"))).toBe(true);
    expect(contains(c("10.0.0.0/8"), c("10.200.1.0/24"))).toBe(true);
    expect(contains(c("10.0.0.0/8"), c("10.1.2.3"))).toBe(true);
  });

  it("a narrower range does not contain a wider one", () => {
    expect(contains(c("10.200.1.0/24"), c("10.0.0.0/8"))).toBe(false);
  });

  it("disjoint ranges neither contain nor overlap", () => {
    expect(contains(c("10.0.0.0/8"), c("11.0.0.0/24"))).toBe(false);
    expect(overlaps(c("10.0.0.0/8"), c("11.0.0.0/24"))).toBe(false);
  });

  it("overlap is symmetric", () => {
    expect(overlaps(c("10.0.0.0/8"), c("10.1.0.0/16"))).toBe(true);
    expect(overlaps(c("10.1.0.0/16"), c("10.0.0.0/8"))).toBe(true);
  });

  it("never across address families", () => {
    expect(contains(c("::/0"), c("1.2.3.4"))).toBe(false);
    expect(overlaps(c("0.0.0.0/0"), c("2001:db8::1"))).toBe(false);
  });

  it("works for IPv6", () => {
    expect(contains(c("2606:4700::/32"), c("2606:4700:10::/48"))).toBe(true);
    expect(contains(c("2606:4700::/32"), c("2606:4701::/48"))).toBe(false);
  });
});

describe("isReservedRange", () => {
  const reserved = (text: string) => isReservedRange(parseCidr(text));

  it.each([
    "0.0.0.0",
    "0.1.2.3",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.0/24",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255"
  ])("refuses IPv4 %s", (text) => {
    expect(reserved(text)).toBe(true);
  });

  it.each([
    "::",
    "::1",
    "64:ff9b::1",
    "100::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "2001::1",
    "2001:db8::1",
    "2002::1",
    "3fff::1"
  ])("refuses IPv6 %s", (text) => {
    expect(reserved(text)).toBe(true);
  });

  it("refuses a range that only partly overlaps a reserved block", () => {
    expect(reserved("8.0.0.0/4")).toBe(true); // contains 10.0.0.0/8
    expect(reserved("2000::/3")).toBe(true); // contains 2001:db8::/32
  });

  it("refuses an IPv4-mapped private address as the IPv4 address", () => {
    expect(reserved("::ffff:10.0.0.1")).toBe(true);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "104.16.132.229",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "198.17.255.255",
    "223.255.255.255",
    "2606:4700::6810:84e5",
    "2606:4700::/32",
    "2a00:1450:4001::/48"
  ])("accepts public %s", (text) => {
    expect(reserved(text)).toBe(false);
  });
});
