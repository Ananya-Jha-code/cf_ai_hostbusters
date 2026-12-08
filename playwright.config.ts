// End-to-end checks in a real browser against a production build served by
// `vite preview` (the M3 browser checklist, A-D, plus layout). Not part of
// `npm test`: chat uses the remote Workers AI binding (needs `wrangler
// login`) and the sweep resolves live DNS. Run with `npm run test:e2e`.
// Screenshots and chat transcripts go to test-results/e2e/ (gitignored).
// HB_E2E_SKIP_CHAT=1 skips the chat questions, the only steps that spend
// Workers AI neurons (PowerShell: $env:HB_E2E_SKIP_CHAT="1"; npm run test:e2e).
import { defineConfig, devices } from "@playwright/test";

// Not vite preview's default 4173, so a preview you have open is left alone.
const PORT = 4180;

// HB_E2E_BASE_URL runs the same tests against a deployed app (for example
// the live workers.dev URL) instead of a local `vite preview`. Use it with
// HB_E2E_SKIP_CHAT=1 so a live run spends no Workers AI neurons.
const LIVE = process.env.HB_E2E_BASE_URL?.replace(/\/$/, "");

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  globalSetup: "./tests/e2e/global-setup.ts",
  // Playwright empties this before each run; screenshots live beside it.
  outputDir: "test-results/playwright",
  // One visitor per test, but one server: keep runs in order and readable.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: LIVE ?? `http://localhost:${PORT}`,
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure"
  },
  webServer:
    LIVE !== undefined
      ? undefined
      : {
          // Its own state directory, so it can run beside a `vite preview` or
          // `vite dev` you have open (--bypass-lock skips Vite's one-server lock).
          command: `npx vite build && npx vite preview --port ${PORT} --strictPort --bypass-lock`,
          env: { HB_PERSIST_DIR: ".wrangler/e2e-state" },
          url: `http://localhost:${PORT}/`,
          reuseExistingServer: false,
          timeout: 180_000,
          stdout: "ignore",
          stderr: "pipe"
        }
});
