// DESIGN §16.5: the model has no tool that approves, releases, cancels,
// keeps or edits. The tool set is an exact list, so adding any tool means
// changing this test. propose_release is Milestone 4.
import { describe, expect, it } from "vitest";
import type { Db } from "../src/agent/db";
import { buildChatTools, TOOL_INPUT_SCHEMAS } from "../src/ai/tools";

const ALLOWED = [
  "explain_finding",
  "get_history",
  "get_hostname",
  "import_hostnames",
  "list_hostnames",
  "start_sweep",
  "sweep_summary"
];

const deps = {
  db: {} as Db,
  now: () => 0,
  startSweep: async () => ({ status: "no-settings" as const }),
  changed: () => {}
};

describe("chat tool set", () => {
  it("is exactly the allowed list", () => {
    expect(Object.keys(buildChatTools(deps)).sort()).toEqual(ALLOWED);
  });

  it("every tool has a schema in TOOL_INPUT_SCHEMAS (so the schema test covers it)", () => {
    expect(Object.keys(TOOL_INPUT_SCHEMAS).sort()).toEqual(ALLOWED);
  });

  it("no tool name suggests a state change the model must not make", () => {
    for (const name of Object.keys(buildChatTools(deps))) {
      expect(name).not.toMatch(
        /approve|release|cancel|keep|edit|update|patch|delete|status|churn|transition/
      );
    }
  });
});
