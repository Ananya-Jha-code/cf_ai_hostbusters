// Milestone 3 step 9: the starter's branding and its image-attach input are
// gone. A source check: the server refuses anything but text (src/ai/gate.ts),
// so the UI must not offer attachments.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function uiSources(): string[] {
  const files = ["src/app.tsx", "src/client.tsx", "index.html"];
  for (const f of readdirSync(join(root, "src/ui"))) files.push(`src/ui/${f}`);
  return files;
}

describe("branding", () => {
  it("names HostBusters, not the starter", () => {
    expect(read("index.html")).toContain("<title>HostBusters</title>");
    expect(JSON.parse(read("package.json")).name).toBe("cf-ai-hostbusters");
    for (const f of [...uiSources(), "package.json"]) {
      expect(read(f), f).not.toMatch(/agent[ -]starter/i);
    }
  });

  it("offers no attachment input", () => {
    for (const f of uiSources()) {
      const src = read(f);
      expect(src, f).not.toMatch(
        /type="file"|Attach images|PaperclipIcon|FileReader|readAsDataURL/
      );
    }
  });
});
