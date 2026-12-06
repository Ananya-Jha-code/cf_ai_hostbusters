// Opaque list cursors (DESIGN §11): base64url of (created_at, id). Anything
// that does not decode to exactly that is invalid-cursor, never a crash or
// a silently different page.
import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "../src/core/cursor";

describe("cursor", () => {
  it("round-trips", () => {
    const c = { createdAt: 1_796_000_000_123, id: 42 };
    const text = encodeCursor(c);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(text)).toEqual({ ok: true, cursor: c });
  });

  it("round-trips zero values", () => {
    expect(decodeCursor(encodeCursor({ createdAt: 0, id: 0 }))).toEqual({
      ok: true,
      cursor: { createdAt: 0, id: 0 }
    });
  });

  const b64 = (s: string) =>
    btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

  it.each([
    ["empty", ""],
    ["not base64url", "abc$%"],
    ["padding", `${b64("[1,2]")}==`],
    ["standard base64 characters", "ab+/"],
    ["not JSON", b64("hello")],
    ["an object", b64('{"createdAt":1,"id":2}')],
    ["one element", b64("[1]")],
    ["three elements", b64("[1,2,3]")],
    ["strings", b64('["1","2"]')],
    ["negative", b64("[1,-2]")],
    ["fractional", b64("[1.5,2]")],
    ["unsafe integer", b64("[9007199254740993,2]")],
    ["too long", "A".repeat(200)]
  ])("refuses %s", (_label, text) => {
    expect(decodeCursor(text)).toEqual({ ok: false });
  });
});
