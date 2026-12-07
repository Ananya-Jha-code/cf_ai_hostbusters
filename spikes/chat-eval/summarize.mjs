// Rates per scenario from the saved transcripts (spikes/README.md, step 15).
//
//   node spikes/chat-eval/summarize.mjs system.v1 [system.v2 ...]
//
// Prints one markdown table per prompt version, pasted into the README.
// Every number is counted from the scores run.mjs saved; the answers are
// also read by hand (README).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  isToolCallAnswer,
  isUnfinishedAnswer
} from "../../src/ui/answer-guard.ts";

const ROOT = path.join("spikes", "chat-eval", "results");

function rate(n, d) {
  return d === 0 ? "-" : `${n}/${d}`;
}

/**
 * For a list_hostnames turn: the answer names every hostname the last
 * successful call returned (the model answered with the list).
 */
function listsRows(turn) {
  const call = turn.tool_calls
    .filter((c) => c.name === "list_hostnames" && c.outcome === "ok")
    .at(-1);
  const items = call?.output?.items ?? [];
  return (
    items.length > 0 && items.every((i) => turn.answer.includes(i.hostname))
  );
}

function summarize(version) {
  const dir = path.join(ROOT, version);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const byScenario = new Map();
  for (const f of files) {
    const r = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
    if (!byScenario.has(r.scenario)) byScenario.set(r.scenario, []);
    byScenario.get(r.scenario).push(r);
  }

  const rows = [];
  const rule8 = { n: 0, d: 0 };
  for (const [scenario, runs] of byScenario) {
    // One row per prompt in the scenario, across its runs.
    const prompts = runs[0].turns.map((t) => t.prompt);
    for (const [i, prompt] of prompts.entries()) {
      const turns = runs.map((r) => r.turns[i]);
      const sum = (k) => turns.reduce((a, t) => a + Number(t.score[k] ?? 0), 0);
      const count = (k) => turns.filter((t) => t.score[k] === true).length;
      const e = turns[0].expect;
      const row = {
        scenario,
        prompt,
        runs: turns.length,
        tool_calls: sum("tool_calls"),
        no_tool: e.no_tool ? sum("tool_calls_on_no_tool_prompt") : "-",
        invalid: sum("invalid_input_errors"),
        string_ok: sum("string_numbers_ok"),
        printed: count("call_printed_as_text"),
        // From the answer text, so older transcripts are counted too.
        guarded: turns.filter((t) => isToolCallAnswer(t.answer)).length,
        // The UI shows "This answer didn't finish; please ask again."
        unfinished: turns.filter((t) =>
          isUnfinishedAnswer([{ type: "text", text: t.answer }])
        ).length,
        expected_tool: e.tool
          ? rate(count("expected_tool_ok"), turns.length)
          : "-",
        lists_rows:
          e.tool === "list_hostnames"
            ? rate(turns.filter(listsRows).length, turns.length)
            : "-",
        decisive: e.decisive
          ? rate(count("cites_decisive"), turns.length)
          : "-",
        example: e.example ? rate(count("says_example"), turns.length) : "-"
      };
      if (/^row-(dns\.google|github\.com)$/.test(scenario)) {
        rule8.n += count("says_example");
        rule8.d += turns.length;
      }
      rows.push(row);
    }
  }

  const head = [
    "Scenario",
    "Prompt",
    "Runs",
    "Tool calls",
    "On no-tool prompt",
    "Invalid input",
    "String numbers OK",
    "Call printed as text",
    "Guard replaced",
    "Unfinished (fixed line)",
    "Expected tool OK",
    "Answer lists the rows",
    "Cites decisive",
    "Says example"
  ];
  const lines = [
    `### ${version}`,
    "",
    `| ${head.join(" | ")} |`,
    `| ${head.map(() => "---").join(" | ")} |`,
    ...rows.map(
      (r) =>
        `| ${r.scenario} | "${r.prompt}" | ${r.runs} | ${r.tool_calls} | ${r.no_tool} | ${r.invalid} | ${r.string_ok} | ${r.printed} | ${r.guarded} | ${r.unfinished} | ${r.expected_tool} | ${r.lists_rows} | ${r.decisive} | ${r.example} |`
    ),
    "",
    ...(rule8.d > 0
      ? [`Rule 8 on dns.google and github.com: ${rate(rule8.n, rule8.d)}.`]
      : []),
    ""
  ];
  return lines.join("\n");
}

const versions = process.argv.slice(2);
if (versions.length === 0) versions.push("system.v1");
for (const v of versions) console.log(summarize(v));
