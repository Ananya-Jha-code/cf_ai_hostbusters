// The browser bundle turns off Zod's eval probe before anything parses, so
// the CSP (no 'unsafe-eval') sees no eval attempt. The browser itself is
// checked by tests/e2e/ (npm run test:e2e).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

describe("zod in the browser bundle", () => {
  it("src/client.tsx imports the Zod config first", () => {
    const firstImport = readFileSync("src/client.tsx", "utf8")
      .split("\n")
      .find((l) => l.startsWith("import "));
    expect(firstImport).toBe('import "./ui/zod-config";');
  });

  it("the config makes Zod jitless", async () => {
    await import("../src/ui/zod-config");
    expect(z.config().jitless).toBe(true);
  });
});
