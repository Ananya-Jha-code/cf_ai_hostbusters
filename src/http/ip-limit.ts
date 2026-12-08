// DESIGN §17: per-IP rate limits through the Workers Rate Limiting binding.
// The binding's API is `limit({ key })` resolving to `{ success }`; it
// counts approximately and per Cloudflare location, so these limits are a
// backstop on top of the exact per-visitor limits in SQLite.

/**
 * Logs, once per isolate and binding, that a per-IP limit is off because
 * its binding is missing (it may not exist on the Workers Free plan). The
 * per-visitor limits and the global neuron budget still apply.
 */
const warned = new Set<string>();
export function warnMissingLimiter(binding: string): void {
  if (warned.has(binding)) return;
  warned.add(binding);
  console.warn(
    `${binding} is missing: per-IP limits are off; per-visitor limits and the daily AI budget still apply. See docs/RUNBOOK.md`
  );
}

/** For tests: forget which warnings were logged. */
export function resetLimiterWarnings(): void {
  warned.clear();
}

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
