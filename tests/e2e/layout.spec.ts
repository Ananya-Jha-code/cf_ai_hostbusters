// Layout with the sample loaded, at two desktop sizes and one narrower than
// the two-column breakpoint (1024 px), where the browser check found the
// table painted over the chat. Screenshots for review, and two checks:
// no point of the left section or the chat is covered by the other, and
// the page does not scroll sideways.
import type { Page } from "@playwright/test";
import { expect, loadSample, openApp, test } from "./fixtures";

/** Points of each region that the other region covers, sampled every 24 px. */
function coveredPoints(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const section = document.querySelector("main > section")!;
    const aside = document.querySelector("main > aside")!;
    const covered: string[] = [];
    for (const [el, other, name] of [
      [section, aside, "section"],
      [aside, section, "chat"]
    ] as const) {
      const b = el.getBoundingClientRect();
      const top = Math.max(b.top, 0) + 4;
      const bottom = Math.min(b.bottom, innerHeight) - 2;
      for (let x = b.left + 4; x < b.right - 2; x += 24) {
        for (let y = top; y < bottom; y += 24) {
          const hit = document.elementFromPoint(x, y);
          if (hit !== null && other.contains(hit))
            covered.push(`${name} at ${Math.round(x)},${Math.round(y)}`);
        }
      }
    }
    return covered;
  });
}

async function checkLayout(page: Page): Promise<void> {
  // Every scroll position of the main area: the overlap can be below the fold.
  const main = page.locator("main");
  const { scrollHeight, clientHeight } = await main.evaluate((m) => ({
    scrollHeight: m.scrollHeight,
    clientHeight: m.clientHeight
  }));
  for (let top = 0; ; top += clientHeight) {
    await main.evaluate((m, t) => m.scrollTo(0, t), top);
    expect(await coveredPoints(page), `scrolled to ${top}`).toEqual([]);
    if (top + clientHeight >= scrollHeight) break;
  }
  await main.evaluate((m) => m.scrollTo(0, 0));
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth
  );
  expect(sideways, "horizontal scroll").toBeLessThanOrEqual(0);
}

for (const size of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1000, height: 800 }
]) {
  test(`layout at ${size.width}x${size.height}`, async ({ page, shot }) => {
    await page.setViewportSize(size);
    await openApp(page);
    await loadSample(page);
    await shot("sample");
    await checkLayout(page);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await shot("settings-open");
    await checkLayout(page);
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    await page.getByRole("button", { name: "dns.google", exact: true }).click();
    await page.getByRole("dialog", { name: "Hostname dns.google" }).waitFor();
    await shot("drawer-open");
    await page.keyboard.press("Escape");
  });
}
