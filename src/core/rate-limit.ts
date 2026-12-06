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
