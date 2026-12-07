// Checklist A: the production build's headers, the agent WebSocket, and no
// CSP violation while the styled components are used (the fixture fails
// the test on any console error or "Refused to" line).
import { readFileSync } from "node:fs";
import { expect, importRows, openApp, test } from "./fixtures";

/** The CSP as public/_headers sets it. */
function cspFromHeadersFile(): string {
  const line = readFileSync("public/_headers", "utf8")
    .split("\n")
    .find((l) => l.trim().startsWith("Content-Security-Policy:"));
  if (line === undefined) throw new Error("no CSP in public/_headers");
  return line.trim().slice("Content-Security-Policy:".length).trim();
}

test("document headers, WebSocket 101, styled components with no CSP errors", async ({
  page,
  shot
}) => {
  // The handshake status is not in Playwright's WebSocket API; Chromium's
  // DevTools protocol reports it.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const wsUrls = new Map<string, string>();
  const handshakes: { url: string; status: number }[] = [];
  cdp.on("Network.webSocketCreated", (e) => wsUrls.set(e.requestId, e.url));
  cdp.on("Network.webSocketHandshakeResponseReceived", (e) =>
    handshakes.push({
      url: wsUrls.get(e.requestId) ?? "",
      status: e.response.status
    })
  );

  const doc = page.waitForResponse(
    (r) => r.request().resourceType() === "document"
  );
  const { visitorId } = await openApp(page);
  const headers = (await doc).headers();
  expect(headers["content-security-policy"]).toBe(cspFromHeadersFile());
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-content-type-options"]).toBe("nosniff");

  await expect
    .poll(() =>
      handshakes.find((h) => h.url.includes(`/agents/sweep-agent/${visitorId}`))
    )
    .toMatchObject({ status: 101 });
  await shot("connected");

  // Styles applied: the header has its own background, not transparent.
  const headerBg = await page
    .locator("header")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(headerBg).not.toBe("rgba(0, 0, 0, 0)");

  const html = page.locator("html");
  const before = await html.getAttribute("data-mode");
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect(html).not.toHaveAttribute("data-mode", before ?? "");
  await shot("theme-toggled");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByText("CNAME target")).toBeVisible();
  await shot("settings-open");
  await page.getByRole("button", { name: "Settings", exact: true }).click();

  await importRows(page, "e2e-csp.example.com, churned");
  await expect(page.getByText("1 created, 0 updated")).toBeVisible();
  const badge = page.locator("tbody span[title]").first();
  await expect(badge).toHaveAttribute("title", /.+/);
  await badge.hover();
  await shot("badge-hover");

  await page.getByRole("button", { name: "e2e-csp.example.com" }).click();
  const drawer = page.getByRole("dialog", {
    name: "Hostname e2e-csp.example.com"
  });
  await expect(drawer).toBeVisible();
  await shot("drawer-open");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();

  await page.getByRole("button", { name: "Toggle theme" }).click();
  await shot("theme-back");
});
