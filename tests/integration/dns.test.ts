// The DoH client and evidence collector in workerd. No network: fetch is
// mocked, but each call first builds a real Request from the client's
// arguments, so workerd validates them. That is how a bad fetch option is
// caught: workerd refuses redirect: "error", which Node accepts.
import { afterEach, describe, expect, it, vi } from "vitest";
import githubA from "../fixtures/doh/github.com.A.json";
import githubAAAA from "../fixtures/doh/github.com.AAAA.json";
import { createDohClient } from "../../src/dns/client";
import { RR } from "../../src/dns/doh-json";
import { collectEvidence } from "../../src/dns/evidence";

// Synthetic: no NS response for github.com was recorded in spike A.
const githubNS = {
  Status: 0,
  TC: false,
  Question: [{ name: "github.com", type: 2 }],
  Answer: [
    { name: "github.com", type: 2, TTL: 900, data: "dns1.p08.nsone.net." }
  ]
};

const BODIES: Record<string, unknown> = {
  "github.com A": githubA,
  "github.com AAAA": githubAAAA,
  "github.com NS": githubNS
};

function mockResolver(status = 200) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init); // validates init
    requests.push(request);
    if (status !== 200)
      return new Response("", {
        status,
        headers: { location: "https://elsewhere.example-cdn.net/" }
      });
    const url = new URL(request.url);
    const key = `${url.searchParams.get("name")} ${url.searchParams.get("type")}`;
    return Response.json(BODIES[key]);
  });
  return requests;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DoH client in workerd", () => {
  it("its fetch options are valid in workerd", async () => {
    const requests = mockResolver();
    const client = createDohClient({ fetch: (...a) => fetch(...a) });
    const r = await client.lookup("github.com", RR.A);
    expect(r).toMatchObject({ ok: true, attempts: 1 });
    expect(requests[0].method).toBe("GET");
    expect(requests[0].redirect).toBe("manual");
    expect(requests[0].headers.get("accept")).toBe("application/dns-json");
  });

  it("a redirect is refused, not followed or retried", async () => {
    const requests = mockResolver(302);
    const client = createDohClient({ fetch: (...a) => fetch(...a) });
    expect(await client.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "http-status",
      attempts: 1
    });
    expect(requests).toHaveLength(1);
  });

  it("collects evidence end to end", async () => {
    mockResolver();
    const client = createDohClient({ fetch: (...a) => fetch(...a) });
    const r = await collectEvidence("github.com", { lookup: client.lookup });
    expect(r).toMatchObject({
      kind: "evidence",
      dns: { kind: "resolved", cnameChain: [], addresses: ["4.236.95.112"] },
      ns: { domain: "github.com", nameservers: ["dns1.p08.nsone.net"] }
    });
  });
});
