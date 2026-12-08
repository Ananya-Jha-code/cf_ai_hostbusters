// Checklist E: the release demo (DESIGN §4 steps 4 and 5, §14) on live DNS
// in demo mode: a drifted row cannot be approved, an approval can be
// cancelled, and an approved abandoned row goes through the 60 s grace
// period, the fresh final check and a simulated release. The release is
// started by the agent's own timer (schedule()); the wait is bounded at
// 180 s, and a timer that does not fire fails the test rather than being
// worked around.
import { expect, loadSample, openApp, test } from "./fixtures";

const GONE = "hostbusters-gone-7q2x9.com";

test("release demo: approve, grace, final check, simulated release", async ({
  page,
  shot
}) => {
  test.setTimeout(300_000);
  await openApp(page);
  await loadSample(page);

  const open = async (hostname: string) => {
    await page.getByRole("button", { name: hostname, exact: true }).click();
    const drawer = page.getByRole("dialog", { name: `Hostname ${hostname}` });
    await expect(drawer).toBeVisible();
    return drawer;
  };
  const close = async () => {
    await page.keyboard.press("Escape");
  };

  // A drifted row (an active customer) has no Approve (§16.3).
  let drawer = await open("github.com");
  await expect(
    drawer.getByText(
      "A drifted hostname is never released: its customer is active."
    )
  ).toBeVisible();
  await expect(
    drawer.getByRole("button", { name: "Approve release" })
  ).toHaveCount(0);
  await shot("drifted-no-approve");
  await close();

  // An approval can be cancelled: back to exactly the class it came from.
  drawer = await open("dns.google");
  await drawer.getByRole("button", { name: "Approve release" }).click();
  await expect(drawer.getByText(/^Release in /)).toBeVisible();
  await drawer.getByRole("button", { name: "Cancel approval" }).click();
  await expect(drawer.getByText("Approval cancelled.")).toBeVisible();
  await expect(drawer.getByText("approved → captive")).toBeVisible();
  await close();

  // The demo: approve, 60 s of grace, then the agent's timer releases it.
  drawer = await open(GONE);
  await drawer.getByRole("button", { name: "Approve release" }).click();
  await expect(drawer.getByText(/^Release in \d+ (s|min)/)).toBeVisible();
  await expect(drawer.getByText("Demo timing")).toBeVisible();
  await shot("approved-grace");

  await expect(
    drawer.getByText(
      "Simulated: released in HostBusters' own records only. Nothing was removed upstream."
    )
  ).toBeVisible({ timeout: 180_000 });
  await expect(drawer.getByText("abandoned → approved")).toBeVisible();
  await expect(drawer.getByText("approved → releasing")).toBeVisible();
  await expect(drawer.getByText("releasing → released")).toBeVisible();
  // The final check is the newest entry in the history.
  await expect(
    drawer.locator("section", { hasText: "Check history" }).locator("ol > li")
  ).toHaveCount(2);
  await shot("released-simulated");
  await close();

  // The table and counts agree.
  const row = page.locator("tbody tr", { hasText: GONE });
  await expect(
    row.locator("span[title]", { hasText: /^released$/ })
  ).toBeVisible();
});
