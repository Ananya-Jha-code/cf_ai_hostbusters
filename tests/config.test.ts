// Configuration facts the edge depends on (DESIGN §11, §16, §17).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PER_IP_API_LIMIT, PER_IP_CHAT_LIMIT } from "../src/config/limits";

const root = new URL("..", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1"
);

type RateLimitConfig = {
  name: string;
  namespace_id: string;
  simple: { limit: number; period: number };
};

function wranglerConfig() {
  const text = readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(
    /^\s*\/\/.*$/gm,
    ""
  );
  return JSON.parse(text) as {
    assets: { run_worker_first: string[]; not_found_handling: string };
    ratelimits: RateLimitConfig[];
  };
}

describe("wrangler.jsonc", () => {
  it("sends /api/* to the Worker before the single-page-app fallback", () => {
    const config = wranglerConfig();
    expect(config.assets.not_found_handling).toBe("single-page-application");
    expect(config.assets.run_worker_first).toEqual(
      expect.arrayContaining(["/agents/*", "/api/*"])
    );
  });

  it("§17: the per-IP rate limit bindings match src/config/limits.ts", () => {
    const limits = Object.fromEntries(
      wranglerConfig().ratelimits.map((r) => [r.name, r])
    );
    expect(limits.API_RATE_LIMITER.simple).toEqual(PER_IP_API_LIMIT);
    expect(limits.CHAT_RATE_LIMITER.simple).toEqual(PER_IP_CHAT_LIMIT);
    for (const r of Object.values(limits)) {
      expect([10, 60]).toContain(r.simple.period);
      expect(r.namespace_id).toMatch(/^[1-9]\d*$/);
    }
    // Bindings sharing a namespace share counters.
    expect(new Set(Object.values(limits).map((r) => r.namespace_id)).size).toBe(
      Object.keys(limits).length
    );
  });
});

// §16.5: the model has no tool that approves, releases, cancels, keeps or
// edits, and nothing is callable from the browser over the WebSocket:
// approve, cancel and keep are REST only (decided in Milestone 4, §9).
describe("no @callable methods yet", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory()
        ? files(path)
        : path.endsWith(".ts") || path.endsWith(".tsx")
          ? [path]
          : [];
    });
  }

  it("src/ has none", () => {
    const hits = files(join(root, "src")).filter((f) =>
      /@callable\s*\(/.test(readFileSync(f, "utf8"))
    );
    expect(hits).toEqual([]);
  });
});
