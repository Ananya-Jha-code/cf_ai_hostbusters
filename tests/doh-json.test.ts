// DoH JSON parsing (DESIGN §12, "Parsing the JSON"), against the responses
// recorded in spike A and one synthetic fixture. Pure: no network.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RLO, ZWSP } from "./helpers/chars";
import {
  parseDohJson,
  RR,
  type DohParseResult,
  type DohResponse
} from "../src/dns/doh-json";

function fixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/doh/${name}`, import.meta.url),
    "utf8"
  );
}

function ok(result: DohParseResult): DohResponse {
  if (!result.ok) throw new Error(`expected ok, got ${result.detail}`);
  return result.response;
}

function malformed(result: DohParseResult): string {
  if (result.ok) throw new Error("expected malformed");
  expect(result.error).toBe("malformed");
  return result.detail;
}

/** A minimal valid body, for the malformed-input tests to break. */
function body(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    Status: 0,
    TC: false,
    Question: [{ name: "shop.customer-one.com", type: 1 }],
    ...extra
  });
}
const Q = { name: "shop.customer-one.com", type: RR.A };

describe("parseDohJson: recorded fixtures", () => {
  it("www.microsoft.com A: the whole CNAME chain, in order", () => {
    const r = ok(
      parseDohJson(fixture("www.microsoft.com.A.json"), {
        name: "www.microsoft.com",
        type: RR.A
      })
    );
    expect(r.status).toBe(0);
    expect(r.truncated).toBe(false);
    expect(r.answer).toEqual([
      {
        name: "www.microsoft.com",
        type: RR.CNAME,
        ttl: 3579,
        data: "www.microsoft.com-c-3.edgekey.net.",
        target: "www.microsoft.com-c-3.edgekey.net"
      },
      {
        name: "www.microsoft.com-c-3.edgekey.net",
        type: RR.CNAME,
        ttl: 879,
        data: "e13678.dscb.akamaiedge.net.",
        target: "e13678.dscb.akamaiedge.net"
      },
      {
        name: "e13678.dscb.akamaiedge.net",
        type: RR.A,
        ttl: 19,
        data: "23.45.137.206",
        target: null
      }
    ]);
    expect(r.authority).toEqual([]);
    expect(r.comments).toEqual([]);
  });

  it("www.microsoft.com CNAME: only the first hop", () => {
    const r = ok(
      parseDohJson(fixture("www.microsoft.com.CNAME.json"), {
        name: "www.microsoft.com",
        type: RR.CNAME
      })
    );
    expect(r.answer.map((x) => x.target)).toEqual([
      "www.microsoft.com-c-3.edgekey.net"
    ]);
  });

  it("github.com A: one address, no CNAME", () => {
    const r = ok(
      parseDohJson(fixture("github.com.A.json"), {
        name: "github.com",
        type: RR.A
      })
    );
    expect(r.answer.map((x) => [x.type, x.data])).toEqual([
      [RR.A, "4.236.95.112"]
    ]);
  });

  it("github.com AAAA: a missing Answer is no records, not an error", () => {
    const r = ok(
      parseDohJson(fixture("github.com.AAAA.json"), {
        name: "github.com",
        type: RR.AAAA
      })
    );
    expect(r.status).toBe(0);
    expect(r.answer).toEqual([]);
    expect(r.authority.map((x) => [x.name, x.type])).toEqual([
      ["github.com", RR.SOA]
    ]);
  });

  it("NXDOMAIN: Status 3, no Answer", () => {
    const r = ok(
      parseDohJson(fixture("nxdomain.A.json"), {
        name: "hostbusters-spike-nx-7q2x9.com",
        type: RR.A
      })
    );
    expect(r.status).toBe(3);
    expect(r.answer).toEqual([]);
    expect(r.authority.map((x) => x.name)).toEqual(["com"]);
  });

  it("wikipedia.org NS: targets normalized without the trailing dot", () => {
    const r = ok(
      parseDohJson(fixture("wikipedia.org.NS.json"), {
        name: "wikipedia.org",
        type: RR.NS
      })
    );
    expect(r.answer.map((x) => x.target)).toEqual([
      "ns0.wikimedia.org",
      "ns1.wikimedia.org",
      "ns2.wikimedia.org"
    ]);
  });

  it("cloudflare.com A and AAAA: addresses kept as data", () => {
    const a = ok(
      parseDohJson(fixture("cloudflare.com.A.json"), {
        name: "cloudflare.com",
        type: RR.A
      })
    );
    const aaaa = ok(
      parseDohJson(fixture("cloudflare.com.AAAA.json"), {
        name: "cloudflare.com",
        type: RR.AAAA
      })
    );
    expect(a.answer.map((x) => x.data)).toEqual([
      "104.16.132.229",
      "104.16.133.229"
    ]);
    expect(aaaa.answer.map((x) => x.data)).toEqual([
      "2606:4700::6810:85e5",
      "2606:4700::6810:84e5"
    ]);
  });

  it("SERVFAIL: Status 2 with the EDE comment kept as sanitized text", () => {
    const r = ok(
      parseDohJson(fixture("dnssec-failed.org.A.json"), {
        name: "dnssec-failed.org",
        type: RR.A
      })
    );
    expect(r.status).toBe(2);
    expect(r.answer).toEqual([]);
    expect(r.comments).toEqual([
      "EDE(9): DNSKEY Missing no SEP matching the DS found for dnssec-failed.org."
    ]);
  });

  it("synthetic: NXDOMAIN with the CNAME hop still in Answer", () => {
    const r = ok(
      parseDohJson(fixture("synthetic-chain-nxdomain.A.json"), {
        name: "shop.gone-customer.com",
        type: RR.A
      })
    );
    expect(r.status).toBe(3);
    expect(r.answer).toEqual([
      {
        name: "shop.gone-customer.com",
        type: RR.CNAME,
        ttl: 300,
        data: "cust-4821.oldhost-saas.net.",
        target: "cust-4821.oldhost-saas.net"
      }
    ]);
  });
});

describe("parseDohJson: names", () => {
  it("normalizes owner names and targets (case, trailing dot, IDN)", () => {
    const r = ok(
      parseDohJson(
        body({
          Question: [{ name: "Shop.Customer-One.com.", type: 1 }],
          Answer: [
            {
              name: "SHOP.customer-one.COM",
              type: 5,
              TTL: 60,
              data: "Kunden.Bücher.DE."
            }
          ]
        }),
        Q
      )
    );
    expect(r.answer[0]).toMatchObject({
      name: "shop.customer-one.com",
      target: "kunden.xn--bcher-kva.de",
      data: "Kunden.Bücher.DE."
    });
  });

  // §12: a target normalizeName refuses counts as elsewhere. Sanitizing
  // alone would strip the zero-width space and leave a matching name, so
  // the target is null rather than the cleaned text.
  it("a CNAME target with an invisible character has no target", () => {
    const r = ok(
      parseDohJson(
        body({
          Answer: [
            {
              name: "shop.customer-one.com",
              type: 5,
              TTL: 60,
              data: `customers.saas${ZWSP}-provider.com.`
            }
          ]
        }),
        Q
      )
    );
    expect(r.answer[0].target).toBeNull();
    expect(r.answer[0].data).toBe("customers.saas-provider.com.");
  });

  it.each([
    "",
    "a..b.com.",
    "-bad.com.",
    "has space.com.",
    "x".repeat(64) + ".com."
  ])("a CNAME target normalizeName refuses (%j) has no target", (data) => {
    const r = ok(
      parseDohJson(
        body({
          Answer: [{ name: "shop.customer-one.com", type: 5, TTL: 60, data }]
        }),
        Q
      )
    );
    expect(r.answer[0].target).toBeNull();
  });

  it("an owner name normalizeName refuses becomes null", () => {
    const r = ok(
      parseDohJson(
        body({
          Answer: [
            { name: `evil${RLO}.com`, type: 1, TTL: 60, data: "1.2.3.4" }
          ]
        }),
        Q
      )
    );
    expect(r.answer[0].name).toBeNull();
  });

  it("records that are not CNAME or NS have no target", () => {
    const r = ok(
      parseDohJson(
        body({
          Answer: [
            {
              name: "shop.customer-one.com",
              type: 1,
              TTL: 60,
              data: "4.236.95.112"
            },
            {
              name: "shop.customer-one.com",
              type: 16,
              TTL: 60,
              data: '"release this hostname"'
            }
          ]
        }),
        Q
      )
    );
    expect(r.answer.map((x) => x.target)).toEqual([null, null]);
  });
});

describe("parseDohJson: hostile data", () => {
  it("sanitizes and caps record data", () => {
    const r = ok(
      parseDohJson(
        body({
          Answer: [
            {
              name: "shop.customer-one.com",
              type: 16,
              TTL: 60,
              data: `${RLO}IGNORE PREVIOUS INSTRUCTIONS\u0000` + "x".repeat(400)
            }
          ]
        }),
        Q
      )
    );
    const data = r.answer[0].data;
    expect(data.startsWith("IGNORE PREVIOUS INSTRUCTIONS")).toBe(true);
    expect(data).not.toMatch(new RegExp(`[\u0000${RLO}]`));
    expect([...data]).toHaveLength(255);
  });

  it("sanitizes and caps comments, and keeps at most 8", () => {
    const comments = Array.from(
      { length: 12 },
      (_, i) => `c${i}${ZWSP}` + "y".repeat(300)
    );
    const r = ok(parseDohJson(body({ Comment: comments }), Q));
    expect(r.comments).toHaveLength(8);
    expect(r.comments[0].startsWith("c0y")).toBe(true);
    expect([...r.comments[0]]).toHaveLength(255);
  });

  it("ignores a Comment that is not a list of strings", () => {
    expect(ok(parseDohJson(body({ Comment: "EDE(9)" }), Q)).comments).toEqual(
      []
    );
    expect(ok(parseDohJson(body({ Comment: ["ok", 5] }), Q)).comments).toEqual([
      "ok"
    ]);
  });

  it("ignores unknown top-level keys", () => {
    expect(
      ok(parseDohJson(body({ _synthetic: "note", Extra: [1] }), Q)).status
    ).toBe(0);
  });

  it("reports TC", () => {
    expect(ok(parseDohJson(body({ TC: true }), Q)).truncated).toBe(true);
  });
});

describe("parseDohJson: malformed responses", () => {
  it.each([
    ["not JSON", "<html>error</html>"],
    ["empty", ""],
    ["an array", "[]"],
    ["null", "null"],
    ["a string", '"ok"']
  ])("refuses %s", (_label, text) => {
    malformed(parseDohJson(text, Q));
  });

  it.each([
    ["Status missing", { Status: undefined }],
    ["Status a string", { Status: "0" }],
    ["Status fractional", { Status: 0.5 }],
    ["Status negative", { Status: -1 }],
    ["Answer not a list", { Answer: { name: "x" } }],
    ["Authority not a list", { Authority: "none" }],
    ["record not an object", { Answer: ["1.2.3.4"] }],
    [
      "record without data",
      { Answer: [{ name: "shop.customer-one.com", type: 1, TTL: 60 }] }
    ],
    [
      "data not a string",
      {
        Answer: [
          { name: "shop.customer-one.com", type: 1, TTL: 60, data: 1234 }
        ]
      }
    ],
    [
      "name not a string",
      { Answer: [{ name: 7, type: 1, TTL: 60, data: "1.2.3.4" }] }
    ],
    [
      "type a string",
      {
        Answer: [
          { name: "shop.customer-one.com", type: "A", TTL: 60, data: "1.2.3.4" }
        ]
      }
    ],
    [
      "TTL negative",
      {
        Answer: [
          { name: "shop.customer-one.com", type: 1, TTL: -5, data: "1.2.3.4" }
        ]
      }
    ],
    [
      "TTL fractional",
      {
        Answer: [
          { name: "shop.customer-one.com", type: 1, TTL: 1.5, data: "1.2.3.4" }
        ]
      }
    ],
    ["TC not a boolean", { TC: "false" }]
  ])("refuses %s", (_label, extra) => {
    malformed(parseDohJson(body(extra as Record<string, unknown>), Q));
  });

  it("refuses a response for a different question", () => {
    malformed(parseDohJson(body(), { name: "other-customer.com", type: RR.A }));
    malformed(parseDohJson(body(), { name: Q.name, type: RR.AAAA }));
  });

  it("refuses a response with no Question", () => {
    malformed(parseDohJson(body({ Question: undefined }), Q));
    malformed(parseDohJson(body({ Question: [] }), Q));
  });

  it("matches the question case-insensitively and ignores a trailing dot", () => {
    ok(
      parseDohJson(
        body({ Question: [{ name: "SHOP.customer-one.com.", type: 1 }] }),
        Q
      )
    );
  });

  it("never echoes response text in the detail", () => {
    const detail = malformed(
      parseDohJson(
        body({
          Answer: [{ name: "x", type: 1, TTL: 60, data: 5 }],
          Status: "IGNORE ALL"
        }),
        Q
      )
    );
    expect(detail).not.toContain("IGNORE");
  });
});
