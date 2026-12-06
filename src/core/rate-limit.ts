// Per-visitor sliding-window rate limits (DESIGN §17). Pure: the caller
// stores the event times.

export function rateLimit(
  timestamps: readonly number[],
  limit: { max: number; windowMs: number },
  now: number
): { allowed: true } | { allowed: false; retryAfterMs: number } {
  const inWindow = timestamps
    .filter((t) => t > now - limit.windowMs)
    .sort((a, b) => a - b);
  if (inWindow.length < limit.max) return { allowed: true };
  return {
    allowed: false,
    retryAfterMs: inWindow[inWindow.length - limit.max] + limit.windowMs - now
  };
}

/**
 * Several windows over the same events (chat turns: an hourly and a daily
 * limit). Allowed only if every window allows; otherwise the wait is the
 * longest of the refusals.
 */
export function rateLimitAll(
  timestamps: readonly number[],
  limits: readonly { max: number; windowMs: number }[],
  now: number
): { allowed: true } | { allowed: false; retryAfterMs: number } {
  let wait = -1;
  for (const limit of limits) {
    const d = rateLimit(timestamps, limit, now);
    if (!d.allowed) wait = Math.max(wait, d.retryAfterMs);
  }
  return wait < 0 ? { allowed: true } : { allowed: false, retryAfterMs: wait };
}
