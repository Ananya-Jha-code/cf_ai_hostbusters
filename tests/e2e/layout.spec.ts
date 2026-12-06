// Layout at two desktop sizes with the sample loaded: screenshots of the
// page, a scrolled table and an open drawer, for review.
import { loadSample, openApp, test } from "./fixtures";

for (const size of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 }
]) {
  test(`layout at ${size.width}x${size.height}`, async ({ page, shot }) => {
    await page.setViewportSize(size);
    await openApp(page);
    await loadSample(page);
    await shot("sample");

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await shot("settings-open");
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    await page.getByRole("button", { name: "dns.google", exact: true }).click();
    await page.getByRole("dialog", { name: "Hostname dns.google" }).waitFor();
    await shot("drawer-open");
    await page.keyboard.press("Escape");
  });
}
