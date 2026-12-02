// Appends every prompt sent to Claude Code to prompts/raw-log.md.
// Runs as a UserPromptSubmit hook. Prints nothing, so it adds nothing to Claude's context.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  try {
    const data = JSON.parse(input);
    const root = process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd();
    const dir = join(root, "prompts");
    mkdirSync(dir, { recursive: true });

    // Redact anything that looks like a secret before it is written.
    const prompt = String(data.prompt ?? "")
      .replace(
        /(api[_-]?token|secret|password)\s*[:=]\s*\S+/gi,
        "$1=[REDACTED]"
      )
      .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[REDACTED]");

    const session = String(data.session_id ?? "").slice(0, 8);
    const entry = `\n### ${new Date().toISOString()} (session ${session})\n\n${prompt}\n`;
    appendFileSync(join(dir, "raw-log.md"), entry, "utf8");
  } catch {
    // Never block a prompt because logging failed.
  }
  process.exit(0);
});
