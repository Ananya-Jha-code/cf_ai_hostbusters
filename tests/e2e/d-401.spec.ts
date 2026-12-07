// Checklist D: a visitor cookie the server no longer accepts. The next API
// call gets 401, the page reloads exactly once, and comes back as a new
// visitor with an empty table; no second reload follows (the guard window
// in src/ui/api.ts is 10 s, so the test watches for 12 s).
import { expect, importRows, openApp, test } from "./fixtures";

const COOKIE = "__Host-hb_visitor";

test("a 401 reloads the page once, as a new visitor", async ({
  page,
  context,
  shot,
  allowConsole
}) => {
  // The browser logs the refused request itself; that is the point here.
  allowConsole(/status of 401/);

  const { visitorId: first } = await openApp(page);
  await importRows(page, "e2e-401.example.com, churned");
  await expect(
    page.getByRole("button", { name: "e2e-401.example.com" })
  ).toBeVisible();
  await shot("before");

  const cookie = (await context.cookies()).find((c) => c.name === COOKIE);
  expect(cookie, "visitor cookie").toBeDefined();
  // The same cookie with one character added, as in the manual check.
  await context.addCookies([{ ...cookie!, value: `${cookie!.value}x` }]);

  const loads: string[] = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) loads.push(f.url());
  });
  const refused = page.waitForResponse(
    (r) => r.url().includes("/api/v1/") && r.status() === 401
  );
  const nextSession = page.waitForResponse(
    async (r) => r.url().endsWith("/api/v1/session") && r.status() === 200,
    { timeout: 20_000 }
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await refused;

  const { visitor_id: second } = (await (await nextSession).json()) as {
    visitor_id: string;
  };
  expect(second).not.toBe(first);
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  await expect(page.getByText(/^No hostnames yet/)).toBeVisible();
  await shot("after-reload");
  expect(loads).toHaveLength(1);

  // No loop: nothing else reloads past the guard window.
  await page.waitForTimeout(12_000);
  expect(loads).toHaveLength(1);
});
