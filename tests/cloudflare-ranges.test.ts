// The bundled Cloudflare ranges (DESIGN §12, §19). A bad entry would make
// routesToUs throw and fail every check, so the list is validated here.
import { describe, expect, it } from "vitest";
import {
  CLOUDFLARE_RANGES,
  CLOUDFLARE_RANGES_FETCHED
} from "../src/core/cloudflare-ranges";
import { inRanges, isReservedRange, parseCidr, parseIp } from "../src/core/ip";

const parsed = () => CLOUDFLARE_RANGES.map(parseCidr);

describe("CLOUDFLARE_RANGES", () => {
  it("has a fetch date", () => {
    expect(CLOUDFLARE_RANGES_FETCHED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("every entry parses as CIDR with an explicit prefix", () => {
    for (const entry of CLOUDFLARE_RANGES) {
      expect(entry).toMatch(/\/\d+$/);
      expect(() => parseCidr(entry)).not.toThrow();
    }
  });

  it("has both IPv4 and IPv6 ranges", () => {
    const versions = new Set(parsed().map((c) => c.version));
    expect(versions).toEqual(new Set([4, 6]));
  });

  it("has no duplicates", () => {
    const keys = parsed().map((c) => `${c.version}/${c.base}/${c.prefix}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("has no private or reserved ranges", () => {
    for (const c of parsed()) expect(isReservedRange(c)).toBe(false);
  });

  it("covers addresses from the spike A fixtures", () => {
    // tests/fixtures/doh/cloudflare.com.A.json and .AAAA.json
    for (const addr of [
      "104.16.132.229",
      "104.16.133.229",
      "2606:4700::6810:84e5"
    ]) {
      const ip = parseIp(addr);
      expect(ip).not.toBeNull();
      expect(inRanges(ip!, parsed())).toBe(true);
    }
  });

  it("does not cover well-known non-Cloudflare addresses", () => {
    // github.com and www.microsoft.com's Akamai edge, from the same fixtures.
    for (const addr of ["4.236.95.112", "23.45.137.206", "8.8.8.8"]) {
      expect(inRanges(parseIp(addr)!, parsed())).toBe(false);
    }
  });
});
