// Unit tests for pure logic in src/core/. Node environment, no Workers pool:
// src/core has no Cloudflare APIs. Deliberately separate from vite.config.ts
// so the Cloudflare, agents and React plugins are not loaded. Integration
// tests in the Workers runtime use vitest.workers.config.ts.
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "tests/integration/**"]
  }
});
