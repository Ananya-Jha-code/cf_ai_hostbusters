// The signed visitor cookie (DESIGN §9). A visitor id is "v" plus 22
// base64url characters (16 random bytes): it is the agent's name and the
// prefix of every CheckWorkflow instance id, so it must match the
// Workflows id pattern, and the fixed "v" means it never starts with "-".
//
// Cookie value: v1.<visitorId>.<sig>, where sig is base64url of
// HMAC-SHA256(COOKIE_SECRET, "hb-visitor-v1:" + visitorId). Verification
// uses crypto.subtle.verify, which compares in constant time.

export const VISITOR_COOKIE = "__Host-hb_visitor";
const VERSION = "v1";
const CONTEXT = "hb-visitor-v1:";
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60; // the browser maximum
const MAX_COOKIE_CHARS = 128;
export const MIN_SECRET_CHARS = 32;

const VISITOR_ID = /^v[A-Za-z0-9_-]{22}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;

export function newVisitorId(): string {
  return `v${toBase64url(crypto.getRandomValues(new Uint8Array(16)))}`;
}

export function isVisitorId(text: string): boolean {
  return VISITOR_ID.test(text);
}

export async function signVisitor(
  secret: string,
  visitorId: string
): Promise<string> {
  if (!isVisitorId(visitorId)) throw new Error("not a visitor id");
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(CONTEXT + visitorId)
  );
  return `${VERSION}.${visitorId}.${toBase64url(new Uint8Array(sig))}`;
}

/** The visitor id, or null for anything that is not a cookie we signed. */
export async function verifyVisitorCookie(
  secret: string,
  value: string
): Promise<string | null> {
  const key = await hmacKey(secret);
  if (value.length > MAX_COOKIE_CHARS) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [version, visitorId, sig] = parts;
  if (version !== VERSION || !isVisitorId(visitorId) || !B64URL.test(sig))
    return null;
  const bytes = fromBase64url(sig);
  if (bytes === null || bytes.length !== 32) return null;
  // Only the canonical encoding: the last of 43 characters has 2 unused
  // bits, so other spellings would decode to the same signature.
  if (toBase64url(bytes) !== sig) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    bytes,
    new TextEncoder().encode(CONTEXT + visitorId)
  );
  return valid ? visitorId : null;
}

/** __Host-: Secure, Path=/, no Domain. SameSite=Lax so links into the app keep the visitor. */
export function visitorCookie(value: string): string {
  return `${VISITOR_COOKIE}=${value}; Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearVisitorCookie(): string {
  return `${VISITOR_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** The first cookie named `name` in a Cookie header. */
export function readCookie(header: string | null, name: string): string | null {
  if (header === null) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const keys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < MIN_SECRET_CHARS) {
    return Promise.reject(
      new Error(`COOKIE_SECRET must be at least ${MIN_SECRET_CHARS} characters`)
    );
  }
  let key = keys.get(secret);
  if (key === undefined) {
    key = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
    keys.set(secret, key);
  }
  return key;
}

function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = text.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
