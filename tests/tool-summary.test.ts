// One line per tool call in the chat panel, from the tool's input and
// output (src/ai/tool-results.ts shapes). Pure; anything unexpected falls
// back to the tool name.
import { describe, expect, it } from "vitest";
import { toolSummary } from "../src/ui/tool-summary";

// Built, not typed: the formatter turns backslash-u escapes into the
// invisible character itself, which a reviewer cannot see.
const RLO = String.fromCharCode(0x202e);

describe("toolSummary", () => {
  it.each([
    [
      "list_hostnames",
      {},
      { total: 6, shown: 6, truncated: false, items: [] },
      "6 hostnames"
    ],
    [
      "list_hostnames",
      { state: "abandoned" },
      { total: 1, shown: 1, truncated: false, items: [] },
      "abandoned: 1 hostname"
    ],
    [
      "list_hostnames",
      {},
      { total: 40, shown: 25, truncated: true, items: [] },
      "25 of 40 hostnames"
    ],
    [
      "get_hostname",
      { hostname: "dns.google" },
      {
        hostname: "dns.google",
        state: "captive",
        latest_check: { decisive_finding: { code: "APEX_IPS_MATCH" } }
      },
      "dns.google: captive, decisive APEX_IPS_MATCH"
    ],
    [
      "get_hostname",
      { hostname: "x.example.com" },
      { hostname: "x.example.com", state: "unknown", latest_check: null },
      "x.example.com: not checked"
    ],
    [
      "get_hostname",
      { hostname: "nope.example.com" },
      { error: "not-found" },
      "nope.example.com: not found"
    ],
    [
      "get_history",
      { hostname: "a.example.com" },
      { hostname: "a.example.com", total_checks: 3, shown: 3, checks: [] },
      "a.example.com: 3 checks"
    ],
    [
      "sweep_summary",
      {},
      { sweep_id: 3, status: "finished" },
      "sweep 3 finished"
    ],
    [
      "sweep_summary",
      {},
      { sweep_id: null, status: "no-sweep-yet" },
      "no sweep yet"
    ],
    [
      "explain_finding",
      { code: "nxdomain" },
      { code: "NXDOMAIN", meaning: "…" },
      "NXDOMAIN"
    ],
    [
      "explain_finding",
      { code: "X" },
      { error: "unknown-finding-code" },
      "unknown code"
    ],
    [
      "import_hostnames",
      {},
      { created: 1, unchanged: 1, refused: 1, results: [] },
      "1 created, 1 unchanged, 1 refused"
    ],
    [
      "import_hostnames",
      {},
      { error: "too-many-hostnames" },
      "too-many-hostnames"
    ],
    [
      "start_sweep",
      {},
      { status: "started", sweep_id: 3, hostnames: 6 },
      "started sweep 3 (6 hostnames)"
    ],
    [
      "start_sweep",
      {},
      { status: "already-running", sweep_id: 2 },
      "sweep 2 already running"
    ],
    ["start_sweep", {}, { status: "no-settings" }, "no settings saved"],
    [
      "start_sweep",
      {},
      { status: "rate-limited", retry_after_seconds: 90 },
      "rate limited, retry in 90 s"
    ]
  ])("%s %j", (name, input, output, text) => {
    expect(toolSummary(name, input, output)).toBe(text);
  });

  it("an unexpected output falls back to the tool name", () => {
    expect(toolSummary("list_hostnames", {}, "weird")).toBe("list_hostnames");
    expect(toolSummary("no_such_tool", {}, {})).toBe("no_such_tool");
  });

  it("text from the output is cleaned of invisible characters", () => {
    expect(
      toolSummary(
        "get_hostname",
        {},
        {
          hostname: `a${RLO}.example.com`,
          state: "healthy",
          latest_check: null
        }
      )
    ).toBe("a.example.com: not checked");
  });
});
