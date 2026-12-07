// DESIGN §17: per-IP rate limits through the Workers Rate Limiting binding.
// The binding's API is `limit({ key })` resolving to `{ success }`; it
// counts approximately and per Cloudflare location, so these limits are a
// backstop on top of the exact per-visitor limits in SQLite.

/** The part of the Rate Limiting binding we use. */
export interface IpRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * The client's IP as Cloudflare saw it. Always set in production; absent
 * in local development, where every request shares one key.
 */
export function clientIp(headers: Headers): string {
  const ip = headers.get("cf-connecting-ip")?.trim();
  return ip === undefined || ip === "" ? "unknown" : ip;
}
