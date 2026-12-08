// DESIGN §12, client limits. One DoH lookup: GET to Cloudflare's resolver
// with accept: application/dns-json, a 3 s timeout covering the request and
// the body, a 64 KB read cap, and one retry with jitter for a network
// error, a timeout or an HTTP 5xx. SERVFAIL arrives as HTTP 200 and is
// returned like any answer; the evidence collector turns it into a
// dns_error. No cache: every lookup goes to the resolver (§12 says why),
// and each request says so (cache: no-store, cache-control: no-cache).
// fetch, the clock-free sleep and randomness are injected for tests.

import {
  DOH_MAX_BODY_BYTES,
  DOH_RETRY_JITTER_MS,
  DOH_TIMEOUT_MS
} from "../config/limits";
import { parseDohJson, RR, type DohResponse } from "./doh-json";

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

const TYPE_NAMES = new Map<number, string>([
  [RR.A, "A"],
  [RR.AAAA, "AAAA"],
  [RR.CNAME, "CNAME"],
  [RR.NS, "NS"]
]);

export type LookupFailure =
  | "timeout"
  | "network"
  | "http-status"
  | "too-large"
  | "malformed";

export type LookupResult =
  | { ok: true; response: DohResponse; attempts: number }
  | { ok: false; failure: LookupFailure; detail: string; attempts: number };

export interface DohClientOptions {
  fetch: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  /** In [0, 1); defaults to Math.random. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface DohClient {
  readonly timeoutMs: number;
  /** `name` must already be normalized (ASCII, lowercase, no trailing dot). */
  lookup(name: string, type: number): Promise<LookupResult>;
}

type Attempt =
  | { ok: true; response: DohResponse }
  | { ok: false; failure: LookupFailure; detail: string; retry: boolean };

export function createDohClient(options: DohClientOptions): DohClient {
  const timeoutMs = options.timeoutMs ?? DOH_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DOH_MAX_BODY_BYTES;
  const random = options.random ?? Math.random;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function attempt(
    name: string,
    type: number,
    typeName: string
  ): Promise<Attempt> {
    const url = new URL(DOH_ENDPOINT);
    url.searchParams.set("name", name);
    url.searchParams.set("type", typeName);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await options.fetch(url, {
        method: "GET",
        // Guarantee 4: nothing between us and the resolver may answer
        // from a cache. The resolver's own record cache (within each
        // record's TTL) is outside any client's control (§12).
        headers: {
          accept: "application/dns-json",
          "cache-control": "no-cache"
        },
        cache: "no-store",
        // workerd refuses "error" (spike: TypeError "must be one of follow or
        // manual"). With "manual" a 3xx arrives as a response and is refused
        // below without a retry: redirects are never followed.
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        const retry = response.status >= 500 && response.status <= 599;
        return {
          ok: false,
          failure: "http-status",
          detail: `HTTP ${response.status}`,
          retry
        };
      }

      const body = await readCapped(response, maxBodyBytes);
      if (body === null) {
        return {
          ok: false,
          failure: "too-large",
          detail: `body over ${maxBodyBytes} bytes`,
          retry: false
        };
      }

      const parsed = parseDohJson(body, { name, type });
      if (!parsed.ok) {
        return {
          ok: false,
          failure: "malformed",
          detail: parsed.detail,
          retry: false
        };
      }
      return { ok: true, response: parsed.response };
    } catch {
      // A timeout aborts fetch or the body read; anything else thrown by
      // fetch is a network error. Neither message is kept: it is not ours.
      if (timedOut) {
        return {
          ok: false,
          failure: "timeout",
          detail: `no answer in ${timeoutMs} ms`,
          retry: true
        };
      }
      return {
        ok: false,
        failure: "network",
        detail: "network error",
        retry: true
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    timeoutMs,
    async lookup(name, type) {
      const typeName = TYPE_NAMES.get(type);
      if (typeName === undefined)
        throw new Error(`unsupported record type ${type}`);

      const first = await attempt(name, type, typeName);
      if (first.ok) return { ok: true, response: first.response, attempts: 1 };
      if (!first.retry) {
        return {
          ok: false,
          failure: first.failure,
          detail: first.detail,
          attempts: 1
        };
      }

      await sleep(random() * DOH_RETRY_JITTER_MS);
      const second = await attempt(name, type, typeName);
      if (second.ok)
        return { ok: true, response: second.response, attempts: 2 };
      return {
        ok: false,
        failure: second.failure,
        detail: second.detail,
        attempts: 2
      };
    }
  };
}

/**
 * Reads the body as text, or returns null once it passes `max` bytes. A
 * Content-Length over the cap is refused before reading anything.
 */
async function readCapped(
  response: Response,
  max: number
): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (response.body === null) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
