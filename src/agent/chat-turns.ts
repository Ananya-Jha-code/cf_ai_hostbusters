// DESIGN §17: per-visitor chat turn limits, so one visitor cannot burn
// the account's Workers AI allowance. Every window in CHAT_TURN_LIMITS
// applies. A refused turn is not counted.
import { CHAT_TURN_LIMITS } from "../config/limits";
import { rateLimitAll } from "../core/rate-limit";
import type { Db } from "./db";

const LONGEST_WINDOW_MS = Math.max(...CHAT_TURN_LIMITS.map((l) => l.windowMs));

export function consumeChatTurn(
  db: Db,
  now: number
): { allowed: true } | { allowed: false; retryAfterMs: number } {
  return db.transaction(() => {
    db.exec("DELETE FROM chat_turns WHERE at <= ?", now - LONGEST_WINDOW_MS);
    const times = db
      .exec<{ at: number }>("SELECT at FROM chat_turns")
      .map((r) => r.at);
    const decision = rateLimitAll(times, CHAT_TURN_LIMITS, now);
    if (decision.allowed)
      db.exec("INSERT INTO chat_turns (at) VALUES (?)", now);
    return decision;
  });
}
