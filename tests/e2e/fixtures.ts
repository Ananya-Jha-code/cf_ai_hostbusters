// Shared e2e fixtures. Every test gets a new browser context, so a new
// visitor with an empty agent. Every test fails on a console error, an
// uncaught page error, a "Refused to ..." line or a CSP violation event,
// unless the test names that exact message as expected (`allowConsole`).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import { OUT } from "./paths";

type Fixtures = {
  /** Messages that would fail the test, collected as they happen. */
  problems: string[];
  /** Console errors matching one of these are expected, not problems. */
  allowConsole: (pattern: RegExp) => void;
  /** Saves test-results/e2e/<test>/<nn>-<name>.png. */
  shot: (name: string) => Promise<void>;
  /** This test's output folder. */
  outDir: string;
};

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export const test = base.extend<Fixtures & { allowed: RegExp[] }>({
  allowed: async ({}, use) => {
    await use([]);
  },

  allowConsole: async ({ allowed }, use) => {
    await use((p) => {
      allowed.push(p);
    });
  },

  problems: [
    async ({ page, allowed }, use) => {
      const problems: string[] = [];
      const isAllowed = (text: string) => allowed.some((p) => p.test(text));
      page.on("console", (m) => {
        const text = m.text();
        if (
          (m.type() === "error" || /Refused to/i.test(text)) &&
          !isAllowed(text)
        )
          problems.push(`console.${m.type()}: ${text}`);
      });
      page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
      // Injected by the browser, not the page, so the CSP does not apply.
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          console.error(
            `CSP violation: ${e.violatedDirective} blocked ${e.blockedURI || "inline"} at ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`
          );
        });
      });
      await use(problems);
      expect(problems, "console errors, page errors or CSP violations").toEqual(
        []
      );
    },
    { auto: true }
  ],

  outDir: async ({}, use, testInfo) => {
    const dir = path.join(
      OUT,
      slug(path.basename(testInfo.file, ".spec.ts")),
      slug(testInfo.title)
    );
    mkdirSync(dir, { recursive: true });
    await use(dir);
  },

  shot: async ({ page, outDir }, use) => {
    let n = 0;
    await use(async (name) => {
      n += 1;
      await page.screenshot({
        path: path.join(
          outDir,
          `${String(n).padStart(2, "0")}-${slug(name)}.png`
        )
      });
    });
  }
});

export { expect };

/** Opens the app as a new visitor; resolves once the WebSocket is open. */
/**
 * HB_E2E_SKIP_CHAT=1 skips the steps that send chat messages, so a live
 * run spends no Workers AI neurons (the Free plan has 10,000 a day).
 */
export const SKIP_CHAT = process.env.HB_E2E_SKIP_CHAT === "1";

export async function openApp(page: Page): Promise<{ visitorId: string }> {
  const session = page.waitForResponse((r) =>
    r.url().endsWith("/api/v1/session")
  );
  await page.goto("/");
  const { visitor_id: visitorId } = (await (await session).json()) as {
    visitor_id: string;
  };
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  return { visitorId };
}

/** Clicks Load sample data and waits for the sweep to check all six rows. */
export async function loadSample(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Load sample data" }).click();
  await expect(page.getByText(/^Sample loaded: 6 created/)).toBeVisible();
  await expect(
    page.getByText(/^Sweep \d+: finished, 6 of 6 checked$/)
  ).toBeVisible({ timeout: 90_000 });
}

/** Pastes rows into the import box and imports them. */
export async function importRows(page: Page, text: string): Promise<void> {
  await page.getByRole("button", { name: "Import hostnames" }).click();
  await page.getByPlaceholder(/shop\.customer-a\.com/).fill(text);
  await page.getByRole("button", { name: "Import", exact: true }).click();
}

export function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
