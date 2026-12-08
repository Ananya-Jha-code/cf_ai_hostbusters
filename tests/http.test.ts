// HTTP edge helpers (DESIGN §9, §11, §17): the signed visitor cookie, the
// Origin rule, ETags and preconditions, RFC 9457 problems, capped JSON
// bodies and route matching. Node has WebCrypto, so signing is real.
import { describe, expect, it } from "vitest";
import {
  clearVisitorCookie,
  newVisitorId,
  readCookie,
  signVisitor,
  verifyVisitorCookie,
  VISITOR_COOKIE,
  visitorCookie
} from "../src/http/cookie";
import {
  checkIfMatch,
  hostnameEtag,
  ifNoneMatchHits,
  settingsEtag,
  sweepEtag
} from "../src/http/etag";
import { isSameOrigin, isUnsafeMethod } from "../src/http/origin";
import { problem } from "../src/http/problem";
import { readJsonBody } from "../src/http/body";
import { matchRoute, type RouteSpec } from "../src/http/router";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";

describe("visitor ids", () => {
  it("are 'v' plus 22 base64url characters, valid as a Workflows id prefix", () => {
    for (let i = 0; i < 50; i++) {
      const id = newVisitorId();
      expect(id).toMatch(/^v[A-Za-z0-9_-]{22}$/);
      expect(id).toMatch(/^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/);
    }
  });

  it("are random", () => {
    expect(new Set(Array.from({ length: 100 }, newVisitorId)).size).toBe(100);
  });
});

describe("signed visitor cookie", () => {
  it("round-trips", async () => {
    const id = newVisitorId();
    const value = await signVisitor(SECRET, id);
    expect(value).toMatch(/^v1\.v[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(await verifyVisitorCookie(SECRET, value)).toBe(id);
  });

  it("refuses a value signed with another secret", async () => {
    const value = await signVisitor(`${SECRET}-other`, newVisitorId());
    expect(await verifyVisitorCookie(SECRET, value)).toBeNull();
  });

  it("refuses a swapped visitor id", async () => {
    const value = await signVisitor(SECRET, newVisitorId());
    const [v, , sig] = value.split(".");
    expect(
      await verifyVisitorCookie(SECRET, `${v}.${newVisitorId()}.${sig}`)
    ).toBeNull();
  });

  it.each([
    "",
    "garbage",
    "v1.vAAAAAAAAAAAAAAAAAAAAAA",
    "v2.vAAAAAAAAAAAAAAAAAAAAAA.AAAA",
    "v1.-AAAAAAAAAAAAAAAAAAAAAA.AAAA",
    "v1.vAAAAAAAAAAAAAAAAAAAAAA.not+base64url",
    "v1.vAAAAAAAAAAAAAAAAAAAAAA.AAAA.extra",
    `v1.vAAAAAAAAAAAAAAAAAAAAAA.${"A".repeat(500)}`
  ])("refuses malformed %j", async (value) => {
    expect(await verifyVisitorCookie(SECRET, value)).toBeNull();
  });

  it("a flipped signature bit fails", async () => {
    const value = await signVisitor(SECRET, newVisitorId());
    const [v, id, sig] = value.split(".");
    // The first character carries 6 bits of the signature.
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    expect(
      await verifyVisitorCookie(SECRET, `${v}.${id}.${flipped}`)
    ).toBeNull();
  });

  // The 43rd character's 2 low bits are unused: "A" and "B" there decode to
  // the same bytes. Only the canonical spelling is accepted.
  it("refuses a non-canonical spelling of a valid signature", async () => {
    const id = newVisitorId();
    const value = await signVisitor(SECRET, id);
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(value.at(-1)!);
    const twin = alphabet[last ^ 1];
    expect(await verifyVisitorCookie(SECRET, value)).toBe(id);
    expect(
      await verifyVisitorCookie(SECRET, value.slice(0, -1) + twin)
    ).toBeNull();
  });

  it("refuses to sign or verify with a short secret", async () => {
    await expect(signVisitor("short", newVisitorId())).rejects.toThrow();
    await expect(verifyVisitorCookie("short", "v1.x.y")).rejects.toThrow();
  });

  it("Set-Cookie: __Host- prefix, HttpOnly, Secure, SameSite=Lax, Path=/, 400 days, no Domain", () => {
    const header = visitorCookie("v1.abc.def");
    expect(header).toBe(
      `${VISITOR_COOKIE}=v1.abc.def; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`
    );
    expect(VISITOR_COOKIE).toBe("__Host-hb_visitor");
    expect(clearVisitorCookie()).toBe(
      `${VISITOR_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
    );
  });

  it("reads the cookie from a Cookie header", () => {
    expect(
      readCookie("a=1; __Host-hb_visitor=v1.x.y; b=2", VISITOR_COOKIE)
    ).toBe("v1.x.y");
    expect(readCookie("a=1", VISITOR_COOKIE)).toBeNull();
    expect(readCookie(null, VISITOR_COOKIE)).toBeNull();
    expect(readCookie("hb_visitor=v1.x.y", VISITOR_COOKIE)).toBeNull();
  });
});

describe("Origin rule", () => {
  const req = (method: string, origin?: string) =>
    new Request("https://app.example-host.dev/api/v1/sweeps", {
      method,
      headers: origin === undefined ? {} : { origin }
    });

  it("same origin passes", () => {
    expect(isSameOrigin(req("POST", "https://app.example-host.dev"))).toBe(
      true
    );
  });

  it.each([
    ["missing", undefined],
    ["null", "null"],
    ["another site", "https://evil.example-attacker.dev"],
    ["another scheme", "http://app.example-host.dev"],
    ["another port", "https://app.example-host.dev:8443"],
    ["a subdomain", "https://x.app.example-host.dev"]
  ])("refuses %s", (_label, origin) => {
    expect(isSameOrigin(req("POST", origin))).toBe(false);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s is unsafe", (m) => {
    expect(isUnsafeMethod(m)).toBe(true);
  });

  it.each(["GET", "HEAD", "OPTIONS"])("%s is safe", (m) => {
    expect(isUnsafeMethod(m)).toBe(false);
  });
});

describe("ETags and preconditions", () => {
  it("formats", () => {
    expect(hostnameEtag(7, 3, 42)).toBe('"7.3.42"');
    expect(hostnameEtag(7, 3, null)).toBe('"7.3.0"');
    expect(settingsEtag(5)).toBe('"settings.5"');
    expect(sweepEtag(4, 2)).toBe('"sweep.4.2"');
  });

  it("If-Match: missing is 428", () => {
    expect(checkIfMatch(null, '"7.3.42"')).toBe("precondition-required");
  });

  it.each(["*", '"7.3.42", "7.3.43"', ""])(
    "If-Match %j is 428: a specific version is required",
    (h) => {
      expect(checkIfMatch(h, '"7.3.42"')).toBe("precondition-required");
    }
  );

  it("If-Match: equal passes, stale or weak is 412", () => {
    expect(checkIfMatch('"7.3.42"', '"7.3.42"')).toBe("ok");
    expect(checkIfMatch('"7.3.41"', '"7.3.42"')).toBe("precondition-failed");
    expect(checkIfMatch('W/"7.3.42"', '"7.3.42"')).toBe("precondition-failed");
    expect(checkIfMatch(' "7.3.42" ', '"7.3.42"')).toBe("ok");
  });

  // A value that is not an entity-tag at all (PowerShell strips the quotes
  // from -H 'If-Match: "settings.0"') is a client error, not a stale tag.
  it.each([
    "7.3.42",
    "settings.0",
    '"7.3.42',
    '7.3.42"',
    "W/7.3.42",
    '"a"b"',
    '"a b"'
  ])("If-Match %j is malformed: invalid", (h) => {
    expect(checkIfMatch(h, '"7.3.42"')).toBe("invalid");
  });

  it("If-None-Match: weak comparison, lists and *", () => {
    expect(ifNoneMatchHits('"7.3.42"', '"7.3.42"')).toBe(true);
    expect(ifNoneMatchHits('W/"7.3.42"', '"7.3.42"')).toBe(true);
    expect(ifNoneMatchHits('"1.1.1", "7.3.42"', '"7.3.42"')).toBe(true);
    expect(ifNoneMatchHits("*", '"7.3.42"')).toBe(true);
    expect(ifNoneMatchHits('"7.3.41"', '"7.3.42"')).toBe(false);
    expect(ifNoneMatchHits(null, '"7.3.42"')).toBe(false);
  });
});

describe("problems (RFC 9457)", () => {
  it("is application/problem+json with type, title, status, never cached", async () => {
    const r = problem(412, "precondition-failed", "The row has changed", {
      errors: [{ field: "x" }]
    });
    expect(r.status).toBe(412);
    expect(r.headers.get("content-type")).toBe("application/problem+json");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({
      type: "/problems/precondition-failed",
      title: "Precondition Failed",
      status: 412,
      detail: "The row has changed",
      errors: [{ field: "x" }]
    });
  });
});

describe("readJsonBody", () => {
  const post = (
    body: BodyInit | null,
    headers: Record<string, string> = { "content-type": "application/json" }
  ) =>
    new Request("https://app.example-host.dev/api/v1/x", {
      method: "POST",
      body,
      headers
    });

  it("parses JSON", async () => {
    expect(await readJsonBody(post('{"a":1}'), 1024)).toEqual({
      ok: true,
      value: { a: 1 }
    });
  });

  it("accepts a charset parameter", async () => {
    const r = await readJsonBody(
      post("[]", { "content-type": "application/json; charset=utf-8" }),
      1024
    );
    expect(r).toEqual({ ok: true, value: [] });
  });

  it.each([
    {},
    { "content-type": "text/plain" },
    { "content-type": "application/x-www-form-urlencoded" }
  ])("415 for content-type %j", async (headers) => {
    const r = await readJsonBody(
      post("{}", headers as Record<string, string>),
      1024
    );
    expect(r).toMatchObject({ ok: false, problem: "unsupported-media-type" });
  });

  it("413 over the cap, by Content-Length or by reading", async () => {
    expect(await readJsonBody(post("x".repeat(2000)), 1024)).toMatchObject({
      ok: false,
      problem: "payload-too-large"
    });
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new TextEncoder().encode("[1,".repeat(500)));
      }
    });
    const r = new Request("https://app.example-host.dev/api/v1/x", {
      method: "POST",
      body: stream,
      headers: { "content-type": "application/json" },
      // @ts-expect-error Node needs duplex for a stream body
      duplex: "half"
    });
    expect(await readJsonBody(r, 1024)).toMatchObject({
      ok: false,
      problem: "payload-too-large"
    });
  });

  it("400 for malformed or empty JSON", async () => {
    expect(await readJsonBody(post("{nope"), 1024)).toMatchObject({
      ok: false,
      problem: "invalid-request"
    });
    expect(await readJsonBody(post(""), 1024)).toMatchObject({
      ok: false,
      problem: "invalid-request"
    });
  });
});

describe("matchRoute", () => {
  const routes: RouteSpec[] = [
    { name: "a", method: "GET", path: "/api/v1/hostnames" },
    { name: "b", method: "GET", path: "/api/v1/hostnames/{id}" },
    { name: "c", method: "PATCH", path: "/api/v1/hostnames/{id}" },
    { name: "d", method: "POST", path: "/api/v1/hostnames:import" }
  ];

  it("matches with params", () => {
    expect(matchRoute(routes, "GET", "/api/v1/hostnames/12")).toMatchObject({
      kind: "match",
      route: { name: "b" },
      params: { id: "12" }
    });
    expect(
      matchRoute(routes, "POST", "/api/v1/hostnames:import")
    ).toMatchObject({ kind: "match", route: { name: "d" } });
  });

  it("405 lists the allowed methods", () => {
    expect(matchRoute(routes, "DELETE", "/api/v1/hostnames/12")).toEqual({
      kind: "method-not-allowed",
      allow: ["GET", "PATCH"]
    });
  });

  it.each([
    "/api/v1/nope",
    "/api/v1/hostnames/12/x",
    "/api/v1/hostnames/",
    "/api/v1/hostnames%3Aimport"
  ])("404 for %s", (path) => {
    expect(matchRoute(routes, "GET", path)).toEqual({ kind: "not-found" });
  });

  it("a param never spans a slash", () => {
    expect(matchRoute(routes, "GET", "/api/v1/hostnames/1/2")).toEqual({
      kind: "not-found"
    });
  });
});
