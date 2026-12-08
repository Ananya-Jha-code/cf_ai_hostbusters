// Integration tests in the Workers runtime (workerd via Miniflare): Durable
// Objects, SQLite, Workflows and schedule(). See DESIGN §19.
//
// Bindings are declared here, not read from wrangler.jsonc: the `wrangler`
// option would also load .dev.vars. There is deliberately no AI binding, so
// these tests prove the non-chat paths (sweeps, REST) work with no AI.
// No network: DoH is served from tests/fixtures/doh/ through a fetch mock.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    agents(),
    cloudflareTest({
      main: "./src/server.ts",
      miniflare: {
        compatibilityDate: "2026-06-11",
        compatibilityFlags: ["nodejs_compat"],
        // A fixed test value; never read from .dev.vars.
        bindings: {
          COOKIE_SECRET: "test-cookie-secret-0123456789abcdef0123456789",
          AI_KILL_SWITCH: "false",
          CHAT_DAILY_NEURON_BUDGET: "8000"
        },
        // §17: the same limits as wrangler.jsonc.
        ratelimits: {
          API_RATE_LIMITER: {
            namespace_id: "1001",
            simple: { limit: 120, period: 60 }
          },
          CHAT_RATE_LIMITER: {
            namespace_id: "1002",
            simple: { limit: 10, period: 60 }
          }
        },
        durableObjects: {
          SweepAgent: { className: "SweepAgent", useSQLite: true },
          NEURON_BUDGET: { className: "NeuronBudget", useSQLite: true }
        },
        workflows: {
          CHECK_WORKFLOW: {
            name: "hostbusters-check",
            className: "CheckWorkflow"
          },
          RELEASE_WORKFLOW: {
            name: "hostbusters-release",
            className: "ReleaseWorkflow"
          }
        }
      }
    })
  ],
  test: { include: ["tests/integration/**/*.test.ts"] }
});
