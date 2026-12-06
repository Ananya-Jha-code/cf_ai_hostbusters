// No literal invisible or bidi characters in src/ or tests/, fixtures
// included: they hide in a diff ("Trojan Source"). Tests that need one
// build it with String.fromCharCode (tests/helpers/chars.ts), because the
// formatter turns backslash-u escapes into the literal character. The set
// is the one hostname normalization refuses (isInvisibleCodePoint), less
// tab, line feed and carriage return.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { isInvisibleCodePoint } from "../src/core/hostname";

const root = join(import.meta.dirname, "..");
const ALLOWED = new Set([0x09, 0x0a, 0x0d]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]
  );
}

/** "path:line:col U+XXXX" for every hidden character in a file. */
function hiddenCharacters(path: string, text: string): string[] {
  const found: string[] = [];
  let line = 1;
  let col = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a) {
      line++;
      col = 0;
      continue;
    }
    col++;
    if (isInvisibleCodePoint(cp) && !ALLOWED.has(cp)) {
      found.push(
        `${path}:${line}:${col} U+${cp.toString(16).toUpperCase().padStart(4, "0")}`
      );
    }
  }
  return found;
}

describe("source files", () => {
  it("contain no literal invisible or bidi characters", () => {
    const found = ["src", "tests"]
      .flatMap((d) => files(join(root, d)))
      .flatMap((f) =>
        hiddenCharacters(relative(root, f), readFileSync(f, "utf8"))
      );
    expect(found).toEqual([]);
  });

  it("the check itself finds one", () => {
    const zwsp = String.fromCharCode(0x200b);
    const rlo = String.fromCharCode(0x202e);
    expect(hiddenCharacters("x.ts", `ok\n\ta${zwsp}b\r\n${rlo}`)).toEqual([
      "x.ts:2:3 U+200B",
      "x.ts:3:1 U+202E"
    ]);
  });
});
