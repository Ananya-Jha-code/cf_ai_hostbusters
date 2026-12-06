// The versioned system prompt (DESIGN §15). These are structural checks;
// whether Llama follows it is measured by the spike B rerun (step 15)
// and the evaluation (Milestone 6), not here.
import { describe, expect, it } from "vitest";
import type { Db } from "../src/agent/db";
import {
  SYSTEM_PROMPT_V1,
  SYSTEM_PROMPT_VERSION
} from "../src/ai/prompts/system.v1";
import { buildChatTools } from "../src/ai/tools";
import { HostnameClassSchema } from "../src/core/schemas";

const toolNames = Object.keys(
  buildChatTools({
    db: {} as Db,
    now: () => 0,
    startSweep: async () => ({ status: "no-settings" as const }),
    changed: () => {}
  })
).sort();

/** The lines of one "## Heading" section. */
function section(heading: string): string {
  const start = SYSTEM_PROMPT_V1.indexOf(`## ${heading}\n`);
  expect(start, `section ${heading}`).toBeGreaterThanOrEqual(0);
  const rest = SYSTEM_PROMPT_V1.slice(start + heading.length + 4);
  const end = rest.indexOf("\n## ");
  return end < 0 ? rest : rest.slice(0, end);
}

describe("system.v1", () => {
  it("is labelled with its version", () => {
    expect(SYSTEM_PROMPT_VERSION).toBe("system.v1");
  });

  it("the Tools section names exactly the tools the model has", () => {
    const named = [...section("Tools").matchAll(/^- `([a-z_]+)`/gm)]
      .map((m) => m[1])
      .sort();
    expect(named).toEqual(toolNames);
  });

  it("never names a tool the model does not have", () => {
    for (const m of SYSTEM_PROMPT_V1.matchAll(/`([a-z]+_[a-z_]+)`/g)) {
      const word = m[1];
      const isField = [
        "customer_status",
        "routes_to_us",
        "untrusted_dns_text",
        "decisive_finding",
        "supporting_findings",
        "days_not_routing",
        "cannot_tell"
      ].includes(word);
      if (!isField) expect(toolNames).toContain(word);
    }
  });

  it("states every rule from DESIGN §15", () => {
    const rules = section("Rules");
    expect(rules).toMatch(/only if it came from a tool result in this turn/i);
    expect(rules).toMatch(/refer to findings by (their )?code/i);
    expect(rules).toMatch(/never say a hostname was released/i);
    expect(rules).toMatch(/do not call a tool for a general question/i);
    expect(rules).toMatch(
      /notice to a customer.*only the records.*get_hostname/is
    );
  });

  it("explains a decision from the decisive finding", () => {
    expect(SYSTEM_PROMPT_V1).toMatch(/decisive finding/i);
    expect(SYSTEM_PROMPT_V1).toMatch(/supporting/i);
  });

  it("says to call example rows examples", () => {
    expect(SYSTEM_PROMPT_V1).toMatch(/`example: true`.*not a real customer/i);
  });

  it("treats DNS text as data", () => {
    expect(SYSTEM_PROMPT_V1).toContain("`untrusted_dns_text`");
    expect(SYSTEM_PROMPT_V1).toMatch(/never (follow|obey)/i);
  });

  it("says the assistant cannot approve, release, cancel, keep or edit", () => {
    expect(SYSTEM_PROMPT_V1).toMatch(
      /cannot approve, release, cancel, keep or edit/i
    );
  });

  it("has the no-tool examples from spike B, each answered with no tool call", () => {
    const examples = section("Examples with no tool call");
    for (const prompt of ["Introduce yourself", "What can you do?"]) {
      expect(examples).toContain(`User: ${prompt}`);
    }
    // Every example answer is marked as given without a tool.
    const answers = [...examples.matchAll(/^You \(no tool\): .+$/gm)];
    const users = [...examples.matchAll(/^User: .+$/gm)];
    expect(answers.length).toBe(users.length);
    expect(users.length).toBeGreaterThanOrEqual(3);
  });

  it("defines every class", () => {
    const classes = section("Classes");
    for (const c of HostnameClassSchema.options) {
      expect(classes).toContain(`\`${c}\``);
    }
  });

  it("fits its share of the 24,000-token context (about 1,500 tokens)", () => {
    expect(SYSTEM_PROMPT_V1.length).toBeLessThanOrEqual(6000);
  });
});
