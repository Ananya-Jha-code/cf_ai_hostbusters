// DoH client limits (DESIGN §12): 3 s timeout, 64 KB read cap, one retry
// with jitter only for a network error, a timeout or an HTTP 5xx. SERVFAIL
// arrives as HTTP 200 and is returned, not retried. No network: fetch is a
// fake that serves recorded fixtures or scripted failures.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createDohClient, type DohClientOptions } from "../src/dns/client";
import { RR } from "../src/dns/doh-json";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/doh/${name}`, import.meta.url), "utf8");

type Handler = (url: URL, init: RequestInit | undefined) => Promise<Response>;

/** A fetch fake that records each call. */
function fakeFetch(...handlers: Handler[]) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url, init });
    const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    return handler(url, init);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json =
  (text: string, status = 200) =>
  async () =>
    new Response(text, {
      status,
      headers: { "content-type": "application/dns-json" }
    });

/** Waits for the abort signal, as a stalled connection would. */
const hang: Handler = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () =>
      reject(new DOMException("aborted", "AbortError"))
    );
  });

function client(
  fetchFn: typeof globalThis.fetch,
  extra: Partial<DohClientOptions> = {}
) {
  const sleeps: number[] = [];
  const c = createDohClient({
    fetch: fetchFn,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra
  });
  return { c, sleeps };
}

const GITHUB_A = fixture("github.com.A.json");

describe("DoH client: request", () => {
  it("sends a GET to cloudflare-dns.com with accept: application/dns-json", async () => {
    const f = fakeFetch(json(GITHUB_A));
    const { c } = client(f.fetch);
    const r = await c.lookup("github.com", RR.A);
    expect(r.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0];
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://cloudflare-dns.com/dns-query"
    );
    expect(url.searchParams.get("name")).toBe("github.com");
    expect(url.searchParams.get("type")).toBe("A");
    expect(init?.method ?? "GET").toBe("GET");
    expect(new Headers(init?.headers).get("accept")).toBe(
      "application/dns-json"
    );
    expect(init?.redirect).toBe("manual");
  });

  it("bypasses HTTP caches explicitly: no-store, and cache-control: no-cache (guarantee 4)", async () => {
    const f = fakeFetch(json(GITHUB_A), json(GITHUB_A));
    const { c } = client(f.fetch);
    await c.lookup("github.com", RR.A);
    await c.lookup("github.com", RR.NS);
    for (const { init } of f.calls) {
      expect(init?.cache).toBe("no-store");
      expect(new Headers(init?.headers).get("cache-control")).toBe("no-cache");
    }
  });

  it.each([
    [RR.AAAA, "AAAA"],
    [RR.CNAME, "CNAME"],
    [RR.NS, "NS"]
  ])("sends type %d as %s", async (type, mnemonic) => {
    const f = fakeFetch(json(fixture("wikipedia.org.NS.json")));
    const { c } = client(f.fetch);
    await c.lookup("wikipedia.org", type);
    expect(f.calls[0].url.searchParams.get("type")).toBe(mnemonic);
  });

  it("refuses to look up a type it does not know", async () => {
    const f = fakeFetch(json(GITHUB_A));
    const { c } = client(f.fetch);
    await expect(c.lookup("github.com", 16)).rejects.toThrow();
    expect(f.calls).toHaveLength(0);
  });
});

describe("DoH client: responses", () => {
  it("returns the parsed response and one attempt", async () => {
    const { c } = client(fakeFetch(json(GITHUB_A)).fetch);
    const r = await c.lookup("github.com", RR.A);
    expect(r).toMatchObject({ ok: true, attempts: 1 });
    expect(r.ok && r.response.answer[0].data).toBe("4.236.95.112");
  });

  it("returns SERVFAIL (HTTP 200, Status 2) without retrying", async () => {
    const f = fakeFetch(json(fixture("dnssec-failed.org.A.json")));
    const { c, sleeps } = client(f.fetch);
    const r = await c.lookup("dnssec-failed.org", RR.A);
    expect(r.ok && r.response.status).toBe(2);
    expect(f.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("returns a malformed body as a failure, not retried", async () => {
    const f = fakeFetch(json("<html>oops</html>"));
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "malformed",
      attempts: 1
    });
    expect(f.calls).toHaveLength(1);
  });

  it("returns an answer to a different question as malformed", async () => {
    const { c } = client(fakeFetch(json(GITHUB_A)).fetch);
    expect(await c.lookup("example-other.com", RR.A)).toMatchObject({
      ok: false,
      failure: "malformed"
    });
  });
});

describe("DoH client: retries", () => {
  it("retries an HTTP 5xx once, after a jittered pause", async () => {
    const f = fakeFetch(json("busy", 503), json(GITHUB_A));
    const { c, sleeps } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: true,
      attempts: 2
    });
    expect(f.calls).toHaveLength(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(0);
    expect(sleeps[0]).toBeLessThan(200);
  });

  it("gives up after the second 5xx", async () => {
    const f = fakeFetch(json("busy", 502), json("busy", 500), json(GITHUB_A));
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "http-status",
      attempts: 2
    });
    expect(f.calls).toHaveLength(2);
  });

  it.each([400, 403, 404, 415, 429])(
    "does not retry HTTP %d",
    async (status) => {
      const f = fakeFetch(json("no", status), json(GITHUB_A));
      const { c } = client(f.fetch);
      expect(await c.lookup("github.com", RR.A)).toMatchObject({
        ok: false,
        failure: "http-status",
        attempts: 1
      });
    }
  );

  it("treats a redirect as a failure, not retried", async () => {
    const f = fakeFetch(json("", 302), json(GITHUB_A));
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      attempts: 1
    });
  });

  it("retries a network error once", async () => {
    const f = fakeFetch(async () => {
      throw new TypeError("fetch failed");
    }, json(GITHUB_A));
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: true,
      attempts: 2
    });
  });

  it("reports a second network error as network", async () => {
    const f = fakeFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "network",
      attempts: 2
    });
  });
});

describe("DoH client: timeout", () => {
  it("times out a stalled request, retries once, then reports timeout", async () => {
    const f = fakeFetch(hang);
    const { c } = client(f.fetch, { timeoutMs: 20 });
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "timeout",
      attempts: 2
    });
    expect(f.calls).toHaveLength(2);
  });

  it("a timeout then an answer succeeds", async () => {
    const f = fakeFetch(hang, json(GITHUB_A));
    const { c } = client(f.fetch, { timeoutMs: 20 });
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: true,
      attempts: 2
    });
  });

  it("the timeout also covers reading the body", async () => {
    const f = fakeFetch(async (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"Status":'));
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError"))
          );
        }
      });
      return new Response(body, { status: 200 });
    });
    const { c } = client(f.fetch, { timeoutMs: 20 });
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "timeout"
    });
  });

  it("defaults to 3 s", () => {
    const f = fakeFetch(json(GITHUB_A));
    expect(createDohClient({ fetch: f.fetch }).timeoutMs).toBe(3000);
  });
});

describe("DoH client: 64 KB read cap", () => {
  const big = "x".repeat(64 * 1024 + 1);

  it("refuses a body over the cap without retrying", async () => {
    const f = fakeFetch(json(big), json(GITHUB_A));
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "too-large",
      attempts: 1
    });
  });

  it("refuses early on a Content-Length over the cap", async () => {
    let pulled = 0;
    const f = fakeFetch(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1024));
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "content-length": String(10 * 1024 * 1024) }
      });
    });
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "too-large"
    });
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops reading a stream that exceeds the cap with no Content-Length", async () => {
    let pulled = 0;
    const f = fakeFetch(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(16 * 1024));
        }
      });
      return new Response(body, { status: 200 });
    });
    const { c } = client(f.fetch);
    expect(await c.lookup("github.com", RR.A)).toMatchObject({
      ok: false,
      failure: "too-large"
    });
    expect(pulled).toBeLessThan(10);
  });

  it("accepts a body exactly at the cap", async () => {
    const at = GITHUB_A + " ".repeat(64 * 1024 - GITHUB_A.length);
    const { c } = client(fakeFetch(json(at)).fetch);
    expect((await c.lookup("github.com", RR.A)).ok).toBe(true);
  });
});
