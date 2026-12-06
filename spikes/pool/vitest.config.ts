// Spike: Workers Vitest integration. Bindings are declared here, not read
// from a Wrangler file: the `wrangler` option would also load .dev.vars.
// No AI binding on purpose (question 4: sweeps must work with no AI).
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    agents(),
    cloudflareTest({
      main: "./src/worker.ts",
      miniflare: {
        compatibilityDate: "2026-06-11",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          SpikeAgent: { className: "SpikeAgent", useSQLite: true }
        },
        workflows: {
          CHECK_WORKFLOW: { name: "spike-check", className: "SpikeWorkflow" }
        }
      }
    })
  ],
  test: { include: ["test/**/*.test.ts"] }
});
