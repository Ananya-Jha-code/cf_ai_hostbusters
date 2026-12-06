// The browser's REST client (DESIGN §11, §19 Milestone 3): JSON in and
// out, ETags, RFC 9457 problems as errors, and a 401 that reloads the page
// once (the edge has cleared the bad cookie, so the reload is a new
// visitor). Pure: fetch and the reload are injected.
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApi, shouldReload } from "../src/ui/api";

type Call = { url: string; init: RequestInit };

function fakeFetch(...responses: Response[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses.shift();
    if (!r) throw new Error("no more responses");
    return r;
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });

const problem = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify({ status, ...body }), {
    status,
    headers: { "content-type": "application/problem+json" }
  });

describe("createApi", () => {
  it("GETs JSON under /api/v1 and returns the body and ETag", async () => {
    const f = fakeFetch(
      json({ settings: null }, 200, { etag: '"settings.0"' })
    );
    const api = createApi({ fetch: f.fn, onUnauthorized: vi.fn() });
    const r = await api.getSettings();
    expect(r).toEqual({ data: { settings: null }, etag: '"settings.0"' });
    expect(f.calls[0].url).toBe("/api/v1/settings");
    expect(f.calls[0].init.method).toBe("GET");
  });

  it("sends JSON bodies and If-Match as given, quotes included", async () => {
    const f = fakeFetch(
      json({ settings: {}, reset: 0 }, 200, { etag: '"settings.1"' })
    );
    const api = createApi({ fetch: f.fn, onUnauthorized: vi.fn() });
    const body = {
      saas_target: "t.example.com",
      apex_ips: [],
      grace_days_abandoned: 7,
      grace_days_captive: 1,
      demo_mode: true,
      inventory_source: "manual" as const
    };
    await api.putSettings(body, '"settings.0"');
    const { init } = f.calls[0];
    expect(init.method).toBe("PUT");
    const headers = new Headers(init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("if-match")).toBe('"settings.0"');
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it("builds list queries and encodes path ids", async () => {
    const f = fakeFetch(
      json({ items: [], next_cursor: null }),
      json({ items: [], next_cursor: null }),
      json({}, 202)
    );
    const api = createApi({ fetch: f.fn, onUnauthorized: vi.fn() });
    await api.listHostnames({ limit: 100 });
    await api.listHostnames({ state: "abandoned", limit: 50, cursor: "abc=" });
    await api.requestCheck(12);
    expect(f.calls.map((c) => c.url)).toEqual([
      "/api/v1/hostnames?limit=100",
      "/api/v1/hostnames?state=abandoned&limit=50&cursor=abc%3D",
      "/api/v1/hostnames/12/check"
    ]);
    expect(f.calls[2].init.method).toBe("POST");
  });

  it("a problem response is an ApiError with its fields", async () => {
    const f = fakeFetch(
      problem(409, {
        type: "/problems/conflict",
        title: "Conflict",
        detail: "save settings first",
        reason: "no-settings"
      })
    );
    const api = createApi({ fetch: f.fn, onUnauthorized: vi.fn() });
    const err = await api.startSweep().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409,
      problem: {
        type: "/problems/conflict",
        detail: "save settings first",
        reason: "no-settings"
      }
    });
    expect((err as Error).message).toBe("save settings first");
  });

  it("a non-JSON error still becomes an ApiError", async () => {
    const f = fakeFetch(new Response("bad gateway", { status: 502 }));
    const api = createApi({ fetch: f.fn, onUnauthorized: vi.fn() });
    await expect(api.getSession()).rejects.toMatchObject({ status: 502 });
  });

  it("401 calls onUnauthorized once and rejects", async () => {
    const onUnauthorized = vi.fn();
    const f = fakeFetch(
      problem(401, { type: "/problems/unauthorized", title: "Unauthorized" })
    );
    const api = createApi({ fetch: f.fn, onUnauthorized });
    await expect(api.listHostnames({ limit: 10 })).rejects.toMatchObject({
      status: 401
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("other errors do not reload", async () => {
    const onUnauthorized = vi.fn();
    const f = fakeFetch(
      problem(403, { type: "/problems/forbidden", title: "Forbidden" })
    );
    const api = createApi({ fetch: f.fn, onUnauthorized });
    await expect(api.getSession()).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("shouldReload", () => {
  it("reloads when there was no recent reload", () => {
    expect(shouldReload(null, 100_000)).toBe(true);
    expect(shouldReload(0, 100_000)).toBe(true);
  });
  it("does not reload again within 10 seconds, so a persistent 401 cannot loop", () => {
    expect(shouldReload(95_000, 100_000)).toBe(false);
    expect(shouldReload(89_999, 100_000)).toBe(true);
  });
});
