// POST /hostnames:import rows (DESIGN §11) and the model's import_hostnames
// tool (§15). Pure parsing: each row is accepted, normalized, or refused
// with a reason; applying rows to SQLite is tested in workerd.
import { describe, expect, it } from "vitest";
import { RLO, ZWSP } from "./helpers/chars";
import { parseImportRows } from "../src/agent/import";

describe("parseImportRows: user", () => {
  it("normalizes hostnames and keeps optional fields", () => {
    expect(
      parseImportRows(
        [
          {
            hostname: " Shop.Customer-One.COM. ",
            customer_ref: "cus_1",
            customer_status: "churned"
          },
          { hostname: "kunden.bücher.de" }
        ],
        "user"
      )
    ).toEqual({
      ok: true,
      rows: [
        {
          index: 0,
          ok: true,
          hostname: "shop.customer-one.com",
          customerRef: "cus_1",
          customerStatus: "churned"
        },
        { index: 1, ok: true, hostname: "kunden.xn--bcher-kva.de" }
      ]
    });
  });

  it("an explicit null customer_ref clears it; absent leaves it alone", () => {
    const r = parseImportRows(
      [{ hostname: "a.customer-one.com", customer_ref: null }],
      "user"
    );
    expect(r.ok && r.rows[0]).toMatchObject({ ok: true, customerRef: null });
    const s = parseImportRows([{ hostname: "a.customer-one.com" }], "user");
    expect(s.ok && s.rows[0]).not.toHaveProperty("customerRef");
  });

  it.each([
    ["*.customer-one.com", "wildcard"],
    ["104.16.132.229", "ip-literal"],
    ["shop.customer.test", "reserved-suffix"],
    ["co.uk", "public-suffix"],
    [`shop${ZWSP}.customer-one.com`, "invalid-characters"]
  ])("refuses hostname %j (%s)", (hostname, reason) => {
    const r = parseImportRows([{ hostname }], "user");
    expect(r.ok && r.rows[0]).toEqual({
      index: 0,
      ok: false,
      error: "invalid-hostname",
      detail: reason
    });
  });

  it.each([
    ["not an object", "shop.customer-one.com"],
    ["no hostname", { customer_ref: "x" }],
    ["hostname not a string", { hostname: 5 }],
    ["unknown field", { hostname: "a.customer-one.com", status: "churned" }],
    ["bad status", { hostname: "a.customer-one.com", customer_status: "left" }],
    [
      "ref too long",
      { hostname: "a.customer-one.com", customer_ref: "x".repeat(129) }
    ],
    [
      "ref with a control character",
      { hostname: "a.customer-one.com", customer_ref: "cus\u0000" }
    ],
    [
      "ref with a bidi override",
      { hostname: "a.customer-one.com", customer_ref: `cus${RLO}1` }
    ]
  ])("refuses a row: %s", (_label, row) => {
    const r = parseImportRows([row], "user");
    expect(r.ok && r.rows[0]).toMatchObject({
      index: 0,
      ok: false,
      error: "invalid-row"
    });
  });

  it("refuses the second copy of a hostname in one request", () => {
    const r = parseImportRows(
      [{ hostname: "a.customer-one.com" }, { hostname: "A.customer-one.com." }],
      "user"
    );
    expect(r.ok && r.rows[1]).toEqual({
      index: 1,
      ok: false,
      error: "duplicate-in-request",
      detail: "same as row 0"
    });
  });

  it("refuses more than 200 rows as a whole", () => {
    const rows = Array.from({ length: 201 }, (_, i) => ({
      hostname: `h${i}.customer-one.com`
    }));
    expect(parseImportRows(rows, "user")).toEqual({
      ok: false,
      error: "too-many-rows"
    });
    expect(parseImportRows(rows.slice(0, 200), "user").ok).toBe(true);
  });

  it("refuses a body that is not a list", () => {
    expect(
      parseImportRows("a.customer-one.com" as unknown as unknown[], "user")
    ).toEqual({
      ok: false,
      error: "not-a-list"
    });
  });
});

// §15, §16.5, §17: the model can create unknown rows and nothing else. A
// prompt like "mark this customer as churned" has no path through import.
describe("parseImportRows: model", () => {
  it("accepts bare hostnames", () => {
    const r = parseImportRows([{ hostname: "a.customer-one.com" }], "model");
    expect(r.ok && r.rows[0]).toEqual({
      index: 0,
      ok: true,
      hostname: "a.customer-one.com"
    });
  });

  it.each([
    [{ hostname: "a.customer-one.com", customer_status: "churned" }],
    [{ hostname: "a.customer-one.com", customer_ref: "cus_1" }],
    [{ hostname: "a.customer-one.com", customer_ref: null }]
  ])("refuses customer fields: %j", (row) => {
    const r = parseImportRows([row], "model");
    expect(r.ok && r.rows[0]).toMatchObject({
      ok: false,
      error: "not-allowed"
    });
  });
});
