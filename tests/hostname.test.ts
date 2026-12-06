import { describe, expect, it } from "vitest";
import {
  isPublicSuffix,
  normalizeHostname,
  normalizeName,
  registrableDomain
} from "../src/core/hostname";

// DESIGN §12, "Hostname normalization".

const ok = (hostname: string) => ({ ok: true, hostname });
const no = (reason: string) => ({ ok: false, reason });

describe("normalizeHostname: basic normalization", () => {
  it("trims and lowercases", () => {
    expect(normalizeHostname("  Shop.Example-Customer.COM \n")).toEqual(
      ok("shop.example-customer.com")
    );
  });

  it("strips one trailing dot", () => {
    expect(normalizeHostname("shop.customer.com.")).toEqual(
      ok("shop.customer.com")
    );
  });

  it("refuses an empty label, including a double trailing dot", () => {
    expect(normalizeHostname("shop.customer.com..")).toEqual(
      no("invalid-label")
    );
    expect(normalizeHostname("shop..customer.com")).toEqual(
      no("invalid-label")
    );
    expect(normalizeHostname(".customer.com")).toEqual(no("invalid-label"));
  });

  it("refuses empty input", () => {
    expect(normalizeHostname("")).toEqual(no("empty"));
    expect(normalizeHostname("   ")).toEqual(no("empty"));
    expect(normalizeHostname(".")).toEqual(no("empty"));
  });
});

describe("normalizeHostname: punycode (UTS #46)", () => {
  it("converts Unicode labels", () => {
    expect(normalizeHostname("Bücher.de")).toEqual(ok("xn--bcher-kva.de"));
    expect(normalizeHostname("shop.ä.de")).toEqual(ok("shop.xn--4ca.de"));
  });

  it("uses non-transitional processing (ß is kept, not mapped to ss)", () => {
    expect(normalizeHostname("faß.de")).toEqual(ok("xn--fa-hia.de"));
  });

  it("maps full-width letters and dots", () => {
    expect(normalizeHostname("ｓｈｏｐ．customer．com")).toEqual(
      ok("shop.customer.com")
    );
  });

  it("keeps a valid xn-- label as it is", () => {
    expect(normalizeHostname("xn--bcher-kva.de")).toEqual(
      ok("xn--bcher-kva.de")
    );
  });

  it("refuses an invalid xn-- label", () => {
    expect(normalizeHostname("xn--a.com")).toEqual(no("idna-error"));
    expect(normalizeHostname("xn--.com")).toEqual(no("idna-error"));
  });
});

describe("normalizeHostname: length limits (after punycode)", () => {
  const label = (c: string, n: number) => c.repeat(n);

  it("allows a 63-character label, refuses 64", () => {
    expect(normalizeHostname(`${label("a", 63)}.com`).ok).toBe(true);
    expect(normalizeHostname(`${label("a", 64)}.com`)).toEqual(
      no("label-too-long")
    );
  });

  it("counts the punycode form of a label", () => {
    // 60 characters of Unicode become a 66-character xn-- label.
    expect(normalizeHostname(`${"ü".repeat(60)}.de`)).toEqual(
      no("label-too-long")
    );
  });

  it("allows 253 characters in total, refuses 254", () => {
    const name253 = [
      label("a", 63),
      label("b", 63),
      label("c", 63),
      label("d", 57),
      "com"
    ].join(".");
    expect(name253).toHaveLength(253);
    expect(normalizeHostname(name253)).toEqual(ok(name253));
    expect(normalizeHostname(`${name253}.`)).toEqual(ok(name253));

    const name254 = name253.replace("d".repeat(57), "d".repeat(58));
    expect(name254).toHaveLength(254);
    expect(normalizeHostname(name254)).toEqual(no("too-long"));
  });
});

describe("normalizeHostname: label rules", () => {
  it("allows letters, digits and inner hyphens", () => {
    expect(normalizeHostname("a-1.b2-c.com")).toEqual(ok("a-1.b2-c.com"));
  });

  it("refuses a hyphen at either edge of a label", () => {
    expect(normalizeHostname("-shop.customer.com")).toEqual(
      no("invalid-label")
    );
    expect(normalizeHostname("shop-.customer.com")).toEqual(
      no("invalid-label")
    );
    expect(normalizeHostname("shop.-customer.com")).toEqual(
      no("invalid-label")
    );
  });

  it("refuses underscores and other symbols", () => {
    expect(normalizeHostname("_acme.customer.com")).toEqual(
      no("invalid-label")
    );
    expect(normalizeHostname("shop!.customer.com").ok).toBe(false);
    expect(normalizeHostname("shop$.customer.com").ok).toBe(false);
  });

  it("requires at least two labels", () => {
    expect(normalizeHostname("customer")).toEqual(no("single-label"));
    expect(normalizeHostname("localhost")).toEqual(no("single-label"));
    expect(normalizeHostname("com")).toEqual(no("single-label"));
  });
});

describe("normalizeHostname: refusals", () => {
  it("refuses IP literals", () => {
    for (const ip of ["1.2.3.4", "1.2.3.4.", "::1", "[::1]", "2606:4700::1"]) {
      expect(normalizeHostname(ip), ip).toEqual(no("ip-literal"));
    }
  });

  it("refuses names the URL parser would turn into an IPv4 address", () => {
    // WHATWG URL reads these as IPv4 (0x7f.1 -> 127.0.0.1, 1.2.3 -> 1.2.0.3).
    expect(normalizeHostname("0x7f.1")).toEqual(no("ip-literal"));
    expect(normalizeHostname("1.2.3")).toEqual(no("ip-literal"));
  });

  it("refuses a name ending in a numeric label", () => {
    expect(normalizeHostname("shop.123").ok).toBe(false);
    expect(normalizeHostname("a.b.0x10").ok).toBe(false);
  });

  it("refuses wildcards", () => {
    expect(normalizeHostname("*.customer.com")).toEqual(no("wildcard"));
    expect(normalizeHostname("shop.*.com")).toEqual(no("wildcard"));
  });

  it("refuses ports, userinfo, paths and other URL parts", () => {
    for (const bad of [
      "customer.com:443",
      "user@customer.com",
      "customer.com/path",
      "customer.com\\path",
      "customer.com?q",
      "customer.com#f",
      "cust%6fmer.com",
      "http://customer.com",
      "shop customer.com"
    ]) {
      expect(normalizeHostname(bad), bad).toEqual(no("invalid-characters"));
    }
  });

  it("refuses zero-width, bidi, soft hyphen and control characters", () => {
    // Code points, not string literals: the formatter would otherwise turn
    // escapes into invisible characters in this file.
    for (const cp of [
      0x200b, // zero-width space
      0x200c, // zero-width non-joiner
      0x200d, // zero-width joiner
      0x2060, // word joiner
      0xfeff, // byte order mark
      0x00ad, // soft hyphen (UTS #46 would drop it silently)
      0x200e, // left-to-right mark
      0x202e, // right-to-left override
      0x2066, // left-to-right isolate
      0x061c, // Arabic letter mark
      0x0000, // NUL
      0x0007, // BEL
      0x007f, // DEL
      0x0085 // next line (C1)
    ]) {
      const ch = String.fromCodePoint(cp);
      const name = `sh${ch}op.customer.com`;
      expect(normalizeHostname(name), cp.toString(16)).toEqual(
        no("invalid-characters")
      );
    }
  });

  it("refuses reserved suffixes", () => {
    for (const suffix of [
      "test",
      "invalid",
      "example",
      "local",
      "internal",
      "localhost",
      "onion",
      "arpa"
    ]) {
      expect(normalizeHostname(`shop.${suffix}`), suffix).toEqual(
        no("reserved-suffix")
      );
      expect(normalizeHostname(`a.b.${suffix.toUpperCase()}.`), suffix).toEqual(
        no("reserved-suffix")
      );
    }
  });

  it("allows example.com: only the .example TLD is reserved here", () => {
    expect(normalizeHostname("shop.example.com")).toEqual(
      ok("shop.example.com")
    );
  });

  it("refuses bare public suffixes", () => {
    expect(normalizeHostname("co.uk")).toEqual(no("public-suffix"));
    expect(normalizeHostname("CO.UK.")).toEqual(no("public-suffix"));
    expect(normalizeHostname("公司.cn")).toEqual(no("public-suffix"));
  });

  it("allows names under a public suffix", () => {
    expect(normalizeHostname("shop.co.uk")).toEqual(ok("shop.co.uk"));
    expect(normalizeHostname("shop.公司.cn")).toEqual(ok("shop.xn--55qx5d.cn"));
  });

  it("applies wildcard and exception rules (*.ck, !www.ck)", () => {
    expect(normalizeHostname("anything.ck")).toEqual(no("public-suffix"));
    expect(normalizeHostname("shop.anything.ck")).toEqual(
      ok("shop.anything.ck")
    );
    expect(normalizeHostname("www.ck")).toEqual(ok("www.ck"));
  });
});

describe("isPublicSuffix", () => {
  it("follows the ICANN rules", () => {
    expect(isPublicSuffix("com")).toBe(true);
    expect(isPublicSuffix("co.uk")).toBe(true);
    expect(isPublicSuffix("xn--55qx5d.cn")).toBe(true);
    expect(isPublicSuffix("foo.ck")).toBe(true);
    expect(isPublicSuffix("www.ck")).toBe(false);
    expect(isPublicSuffix("customer.com")).toBe(false);
  });

  it("does not include the private section", () => {
    expect(isPublicSuffix("github.io")).toBe(false);
    expect(isPublicSuffix("pages.dev")).toBe(false);
  });
});

describe("normalizeName: mechanics only, for DNS evidence names", () => {
  it("normalizes without the policy refusals", () => {
    expect(normalizeName("Customers.SaaS-Provider.TEST.")).toEqual(
      ok("customers.saas-provider.test")
    );
    expect(normalizeName("co.uk")).toEqual(ok("co.uk"));
    expect(normalizeName("localhost")).toEqual(ok("localhost"));
  });

  it("still refuses bad characters, IPs and bad labels", () => {
    expect(normalizeName(`sh${String.fromCodePoint(0x200b)}op.com`)).toEqual(
      no("invalid-characters")
    );
    expect(normalizeName("1.2.3.4")).toEqual(no("ip-literal"));
    expect(normalizeName("-a.com")).toEqual(no("invalid-label"));
    expect(normalizeName("*.a.com")).toEqual(no("invalid-label"));
  });
});

// §12 evidence 3: NS is queried for the registrable domain of H, which is
// the public suffix (ICANN section) plus one label.
describe("registrableDomain", () => {
  it.each([
    ["www.microsoft.com", "microsoft.com"],
    ["microsoft.com", "microsoft.com"],
    ["a.b.c.shop.customer-one.com", "customer-one.com"],
    ["shop.customer.co.uk", "customer.co.uk"],
    ["customer.co.uk", "customer.co.uk"],
    ["www.kunden.xn--bcher-kva.de", "xn--bcher-kva.de"],
    // An unlisted TLD falls under the implicit "*" rule.
    ["shop.customer.unlistedtld", "customer.unlistedtld"]
  ])("%s -> %s", (name, expected) => {
    expect(registrableDomain(name)).toBe(expected);
  });

  it("follows wildcard and exception rules", () => {
    // *.kawasaki.jp is a wildcard rule and !city.kawasaki.jp an exception.
    expect(registrableDomain("www.city.kawasaki.jp")).toBe("city.kawasaki.jp");
    expect(registrableDomain("shop.customer.foo.kawasaki.jp")).toBe(
      "customer.foo.kawasaki.jp"
    );
  });

  it("is null for a public suffix itself", () => {
    expect(registrableDomain("com")).toBeNull();
    expect(registrableDomain("co.uk")).toBeNull();
    expect(registrableDomain("foo.kawasaki.jp")).toBeNull();
  });
});
