// Records the HostBusters demo (DESIGN §4) with Playwright against the
// live app, then makes docs/demo/hostbusters-demo.mp4 and
// docs/demo/hostbusters.gif with ffmpeg (ffmpeg-static).
//
//   npm run demo:record
//
// Env:
//   HB_DEMO_BASE_URL   the app (default: the live workers.dev URL)
//   HB_DEMO_SKIP_CHAT  "1" skips the chat question, which calls Workers AI
//                      (the Free plan has 10,000 neurons a day)
//
// Flow: load the sample, the sweep, github.com (drifted) has no Approve,
// approve the abandoned row (the "Demo timing" countdown), the 60 s grace
// (sped up in the video, with a caption saying so), released, Simulated,
// the timeline; then one chat question unless skipped. Captions are drawn
// into the page so they are part of the recording.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import ffmpeg from "ffmpeg-static";

const BASE = (
  process.env.HB_DEMO_BASE_URL ??
  "https://cf-ai-hostbusters.ananyajha.workers.dev"
).replace(/\/$/, "");
const SKIP_CHAT = process.env.HB_DEMO_SKIP_CHAT === "1";
const SIZE = { width: 1280, height: 720 };
/** How much faster the grace wait plays in the video. */
const SPEEDUP = 8;
const GONE = "hostbusters-gone-7q2x9.com";
const RAW = path.join("test-results", "demo");
const OUT = path.join("docs", "demo");
const GIF_MAX_BYTES = 10 * 1024 * 1024;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function caption(page, text) {
  await page.evaluate((t) => {
    let el = document.getElementById("hb-demo-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "hb-demo-caption";
      Object.assign(el.style, {
        // Bottom left, over the table: the drawer (max 576 px) is on the
        // right, and its timeline is at its bottom.
        position: "fixed",
        left: "24px",
        bottom: "24px",
        maxWidth: "620px",
        padding: "10px 18px",
        borderRadius: "10px",
        background: "rgba(15, 23, 42, 0.88)",
        color: "#fff",
        font: "600 18px/1.35 system-ui, sans-serif",
        textAlign: "center",
        zIndex: "2147483647",
        pointerEvents: "none"
      });
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
}

async function record() {
  rmSync(RAW, { recursive: true, force: true });
  mkdirSync(RAW, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: SIZE,
    recordVideo: { dir: RAW, size: SIZE }
  });
  const page = await context.newPage();
  const t0 = Date.now();
  const mark = () => (Date.now() - t0) / 1000;

  await page.goto(BASE);
  await page.getByText("Connected", { exact: true }).waitFor();
  await caption(
    page,
    "HostBusters finds custom hostnames that customers abandoned"
  );
  await pause(3000);

  await caption(
    page,
    "Load the sample: six real public hostnames, made-up customer statuses"
  );
  await pause(1500);
  await page.getByRole("button", { name: "Load sample data" }).click();
  await page
    .getByText(/^Sweep \d+: finished, 6 of 6 checked$/)
    .waitFor({ timeout: 90_000 });
  await caption(
    page,
    "The sweep checked live DNS: every row has a class from its evidence"
  );
  await pause(4000);

  const open = async (hostname) => {
    await page.getByRole("button", { name: hostname, exact: true }).click();
    const drawer = page.getByRole("dialog", { name: `Hostname ${hostname}` });
    await drawer.waitFor();
    return drawer;
  };

  let drawer = await open("github.com");
  await caption(
    page,
    "github.com: an active customer routing elsewhere is drifted, and is never released"
  );
  await drawer
    .getByText("A drifted hostname is never released")
    .scrollIntoViewIfNeeded();
  await pause(4500);
  await page.keyboard.press("Escape");
  await pause(800);

  drawer = await open(GONE);
  await caption(
    page,
    "This customer churned and the name no longer resolves: abandoned"
  );
  await pause(3500);
  await drawer.getByRole("button", { name: "Approve release" }).click();
  await drawer.getByText("Demo timing").waitFor();
  await caption(
    page,
    "Approved. Demo mode shortens the grace period to 60 seconds"
  );
  await pause(4000);

  const graceStart = mark();
  await caption(
    page,
    `Waiting out the 60 s grace period (sped up ${SPEEDUP}x in this video)`
  );
  await drawer
    .getByText(/^Simulated: released in HostBusters' own records only/)
    .waitFor({ timeout: 180_000 });
  const graceEnd = mark();

  await caption(
    page,
    "A fresh, uncached final check passed, then the release: Simulated in manual mode"
  );
  await pause(4000);
  await drawer.getByText("releasing → released").scrollIntoViewIfNeeded();
  await caption(
    page,
    "The timeline: approved, releasing, released, each with its evidence"
  );
  await pause(4500);
  await page.keyboard.press("Escape");

  if (!SKIP_CHAT) {
    const box = page.getByPlaceholder("Ask about a hostname...");
    await caption(
      page,
      "Ask the agent: it answers from stored evidence, by finding code"
    );
    await box.fill("Why is github.com drifted?");
    await pause(1500);
    await box.press("Enter");
    // Every message shows when the server stamped it: the question and the
    // answer make two (as in tests/e2e/c-sample-flow.spec.ts).
    await page.waitForFunction(
      () => document.querySelectorAll("main > aside span[title]").length >= 2,
      undefined,
      { timeout: 90_000 }
    );
    await pause(8000);
  }

  await caption(
    page,
    "github.com is still drifted; the abandoned row is released"
  );
  await pause(3000);
  await context.close();
  await browser.close();

  const webm = readdirSync(RAW).find((f) => f.endsWith(".webm"));
  if (!webm) throw new Error("no video recorded");
  return { webm: path.join(RAW, webm), graceStart, graceEnd };
}

function encode({ webm, graceStart, graceEnd }) {
  mkdirSync(OUT, { recursive: true });
  const mp4 = path.join(OUT, "hostbusters-demo.mp4");
  const gif = path.join(OUT, "hostbusters.gif");
  const a = graceStart.toFixed(2);
  const b = graceEnd.toFixed(2);
  // Normal speed, the grace wait sped up, normal speed.
  const filter =
    `[0:v]trim=0:${a},setpts=PTS-STARTPTS[v0];` +
    `[0:v]trim=${a}:${b},setpts=(PTS-STARTPTS)/${SPEEDUP}[v1];` +
    `[0:v]trim=${b},setpts=PTS-STARTPTS[v2];` +
    `[v0][v1][v2]concat=n=3:v=1:a=0[v]`;
  execFileSync(ffmpeg, [
    "-y",
    "-loglevel",
    "error",
    "-i",
    webm,
    "-filter_complex",
    filter,
    "-map",
    "[v]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "24",
    "-movflags",
    "+faststart",
    mp4
  ]);
  // A GIF under 10 MB: smaller and fewer frames until it fits.
  for (const [width, fps, colors] of [
    [960, 8, 128],
    [800, 7, 96],
    [720, 6, 64],
    [640, 5, 48]
  ]) {
    const tmp = `${gif}.tmp.gif`;
    execFileSync(ffmpeg, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      mp4,
      "-vf",
      `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${colors}:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      tmp
    ]);
    if (statSync(tmp).size <= GIF_MAX_BYTES) {
      renameSync(tmp, gif);
      return { mp4, gif, width, fps };
    }
    rmSync(tmp);
  }
  throw new Error("could not make a GIF under 10 MB");
}

const recorded = await record();
const out = encode(recorded);
const mb = (f) => (statSync(f).size / 1024 / 1024).toFixed(2);
console.log(
  `grace wait ${recorded.graceStart.toFixed(1)}s to ${recorded.graceEnd.toFixed(1)}s, sped up ${SPEEDUP}x; chat ${SKIP_CHAT ? "skipped" : "recorded"}`
);
console.log(`${out.mp4}: ${mb(out.mp4)} MB`);
console.log(`${out.gif}: ${mb(out.gif)} MB (${out.width}px, ${out.fps} fps)`);
