// Configuration facts the edge depends on (DESIGN §11, §16, §17).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/,
  "$1"
);

describe("wrangler.jsonc", () => {
  it("sends /api/* to the Worker before the single-page-app fallback", () => {
    const text = readFileSync(join(root, "wrangler.jsonc"), "utf8").replace(
      /^\s*\/\/.*$/gm,
      ""
    );
    const config = JSON.parse(text) as {
      assets: { run_worker_first: string[]; not_found_handling: string };
    };
    expect(config.assets.not_found_handling).toBe("single-page-application");
    expect(config.assets.run_worker_first).toEqual(
      expect.arrayContaining(["/agents/*", "/api/*"])
    );
  });
});

// §16.5: the model has no tool that approves, releases, cancels, keeps or
// edits, and nothing is callable from the browser over the WebSocket in
// Milestone 2. Milestone 4 replaces this with an allow-list of @callable
// methods (approveRelease, cancelRelease, keep).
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
