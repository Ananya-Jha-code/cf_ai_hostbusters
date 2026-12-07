// Checklist C: the whole sample flow on live DNS and the real model. Load
// sample data, the sweep, counts and order, the dns.google drawer, Check
// now, settings, import, then three chat questions whose transcripts are
// saved for review without assertions (the model's answers vary; step 15
// measures them). The counts assume live DNS still gives the classes
// recorded in DESIGN §19. HB_E2E_SKIP_CHAT=1 skips the chat questions,
// which are the only steps that spend Workers AI neurons.
import path from "node:path";
import type { Page } from "@playwright/test";
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../../src/seed/sample";
import { sampleCaveat, sampleHostnamesIn } from "../../src/ui/sample-caveat";
import {
  expect,
  importRows,
  openApp,
  SKIP_CHAT,
  test,
  writeJson
} from "./fixtures";

const ORDER = [
  "dns.google",
  "hostbusters-gone-7q2x9.com",
  "github.com",
  "hostbusters-watch-3k8p1.com",
  "cloudflare.com",
  "www.microsoft.com"
];

const COUNTS: [string, number][] = [
  ["captive", 1],
  ["abandoned", 1],
  ["suspect", 0],
  ["drifted", 1],
  ["watching", 1],
  ["healthy", 2],
  ["not checked", 0]
];

const QUESTIONS = [
  "Why is dns.google captive?",
  "Which hostnames should we release, and why?",
  "Introduce yourself"
];

type StoredMessage = { id: string; role: string; parts: unknown[] };

async function storedMessages(
  page: Page,
  visitorId: string
): Promise<StoredMessage[]> {
  const r = await page.request.get(
    `/agents/sweep-agent/${visitorId}/get-messages`
  );
  expect(r.status()).toBe(200);
  return (await r.json()) as StoredMessage[];
}

test("sample flow: sweep, table, drawer, settings, import, chat", async ({
  page,
  shot,
  outDir
}, testInfo) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  const { visitorId } = await openApp(page);
  await shot("empty");

  // C1: no saved settings, so no question.
  await page.getByRole("button", { name: "Load sample data" }).click();
  await expect(
    page.getByText("Sample loaded: 6 created, 0 updated. Sweep 1 started.")
  ).toBeVisible();
  expect(dialogs).toEqual([]);
  await shot("sample-loaded");

  // C2: the sweep finishes, and the counts.
  await expect(page.getByText("Sweep 1: finished, 6 of 6 checked")).toBeVisible(
    { timeout: 90_000 }
  );
  for (const [label, n] of COUNTS) {
    await expect(
      page.getByText(new RegExp(`^${n} ${label}$`)),
      label
    ).toBeVisible();
  }
  await shot("sweep-finished");

  // C3: order, and the watching tooltip.
  await expect(page.locator("tbody tr td:first-child button")).toHaveText(
    ORDER
  );
  const watching = page.locator("tbody span[title]", { hasText: /^watching$/ });
  await expect(watching).toHaveAttribute("title", /7 days/);
  await watching.hover();
  await shot("table-order");

  // C4: the dns.google drawer.
  await page.getByRole("button", { name: "dns.google", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Hostname dns.google" });
  await expect(drawer).toBeVisible();
  const decisive = drawer.locator("li", { hasText: "decisive" }).first();
  await expect(decisive).toContainText("APEX_IPS_MATCH");
  await expect(decisive).toContainText(/observed: .*8\.8\.\d+\.\d+/);
  await expect(drawer.getByText(/8\.8\.[48]\.[48]/).first()).toBeVisible();
  await expect(drawer.getByText("new → unknown")).toBeVisible();
  await expect(drawer.getByText("unknown → captive")).toBeVisible();
  await shot("drawer-dns-google");

  // C5: Check now adds a second history entry; Escape closes.
  const history = drawer.locator("section", { hasText: "Check history" });
  await expect(history.locator("ol > li")).toHaveCount(1);
  await drawer.getByRole("button", { name: "Check now" }).click();
  await expect(history.locator("ol > li")).toHaveCount(2, { timeout: 30_000 });
  await shot("drawer-after-check-now");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  // C6: settings show the sample; import one row.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(
    page.getByPlaceholder("customers.your-saas.example")
  ).toHaveValue(SAMPLE_SETTINGS.saas_target);
  await expect(page.getByPlaceholder("192.0.2.0/24")).toHaveValue(
    /8\.8\.8\.0\/24/
  );
  await shot("settings");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await importRows(page, "test.example.com, churned");
  await expect(
    page.getByText("1 created, 0 updated, 0 unchanged, 0 refused")
  ).toBeVisible();
  const newRow = page.locator("tbody tr", { hasText: "test.example.com" });
  await expect(newRow.locator("span[title]")).toHaveText("not checked");
  await shot("imported");

  // C7-C9: three questions; transcripts only.
  if (SKIP_CHAT) {
    testInfo.annotations.push({
      type: "skipped",
      description: "chat questions C7-C9 (HB_E2E_SKIP_CHAT=1): no neurons spent"
    });
    return;
  }
  const box = page.getByPlaceholder("Ask about a hostname...");
  for (const [i, question] of QUESTIONS.entries()) {
    await expect(box).toBeEnabled();
    await box.fill(question);
    await box.press("Enter");
    // The turn is stored when it ends: a user and an assistant message each.
    await expect
      .poll(
        async () => {
          const m = await storedMessages(page, visitorId);
          return m.length === 2 * (i + 1) && m.at(-1)?.role === "assistant";
        },
        { timeout: 120_000, intervals: [1000] }
      )
      .toBe(true);
    await expect(box).toBeEnabled({ timeout: 30_000 });
    // Every message shows when the server stamped it.
    await expect(page.locator("main > aside span[title]")).toHaveCount(
      2 * (i + 1)
    );
    const stored = await storedMessages(page, visitorId);
    // Whatever the model said: an answer naming a sample row gets the caveat.
    const answer = stored
      .at(-1)!
      .parts.map((p) => {
        const part = p as { type?: string; text?: string };
        return part.type === "text" ? (part.text ?? "") : "";
      })
      .join("\n");
    const caveat = sampleCaveat(
      sampleHostnamesIn(
        answer,
        SAMPLE_ROWS.map((r) => r.hostname)
      )
    );
    // .last(): an earlier answer may name the same rows.
    if (caveat !== null)
      await expect(
        page.locator("main > aside").getByText(caveat).last()
      ).toBeVisible();
    await shot(`chat-${i + 1}`);
    writeJson(path.join(outDir, `chat-${i + 1}.json`), {
      question,
      // What the panel shows, tool summary lines included.
      shown: await page.locator("main > aside").innerText(),
      // The stored turn: tool inputs and outputs exactly as the model saw them.
      messages: stored.slice(-2)
    });
  }
});
