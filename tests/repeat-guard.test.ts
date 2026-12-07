// The repeat guard (spike B rerun follow-up): within one turn, an exact
// repeat of a tool call (same tool, same parsed input) gets a fixed error
// instead of running again. Pure; tools are stand-ins.
import { describe, expect, it } from "vitest";
import { REPEAT_RESULT, guardRepeats } from "../src/ai/repeat-guard";

type Exec = (input: unknown, options: unknown) => Promise<unknown>;

function fakeTools() {
  const calls: { name: string; input: unknown }[] = [];
  const make = (name: string) => ({
    description: name,
    execute: (async (input: unknown) => {
      calls.push({ name, input });
      return { ran: name, input };
    }) as Exec
  });
  return {
    calls,
    tools: {
      list_hostnames: make("list_hostnames"),
      get_hostname: make("get_hostname")
    }
  };
}

const OPTS = { toolCallId: "c", messages: [] };

describe("guardRepeats", () => {
  it("the first call runs", async () => {
    const { tools, calls } = fakeTools();
    const g = guardRepeats(tools);
    expect(await g.list_hostnames.execute({ limit: 3 }, OPTS)).toEqual({
      ran: "list_hostnames",
      input: { limit: 3 }
    });
    expect(calls).toHaveLength(1);
  });

  it("an exact repeat gets the fixed error and does not run", async () => {
    const { tools, calls } = fakeTools();
    const g = guardRepeats(tools);
    await g.list_hostnames.execute({ limit: 3 }, OPTS);
    expect(await g.list_hostnames.execute({ limit: 3 }, OPTS)).toEqual(
      REPEAT_RESULT
    );
    expect(await g.list_hostnames.execute({ limit: 3 }, OPTS)).toEqual(
      REPEAT_RESULT
    );
    expect(calls).toHaveLength(1);
  });

  it("the error says to answer from the result", () => {
    expect(REPEAT_RESULT).toEqual({
      error: "repeat",
      detail: "You already have this result; answer from it."
    });
  });

  it("key order does not make a different call", async () => {
    const { tools, calls } = fakeTools();
    const g = guardRepeats(tools);
    await g.list_hostnames.execute({ state: "captive", limit: 3 }, OPTS);
    expect(
      await g.list_hostnames.execute({ limit: 3, state: "captive" }, OPTS)
    ).toEqual(REPEAT_RESULT);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["other arguments", "list_hostnames", { limit: 4 }],
    ["an added argument", "list_hostnames", { limit: 3, state: "captive" }],
    ["no arguments", "list_hostnames", {}],
    ["another tool, same arguments", "get_hostname", { limit: 3 }]
  ])("%s run", async (_label, name, input) => {
    const { tools, calls } = fakeTools();
    const g = guardRepeats(tools);
    await g.list_hostnames.execute({ limit: 3 }, OPTS);
    await g[name as keyof typeof g].execute(input, OPTS);
    expect(calls).toHaveLength(2);
  });

  it("each guarded set starts fresh (one per turn)", async () => {
    const { tools, calls } = fakeTools();
    await guardRepeats(tools).list_hostnames.execute({ limit: 3 }, OPTS);
    await guardRepeats(tools).list_hostnames.execute({ limit: 3 }, OPTS);
    expect(calls).toHaveLength(2);
  });

  it("keeps everything else about a tool", () => {
    const { tools } = fakeTools();
    expect(guardRepeats(tools).get_hostname.description).toBe("get_hostname");
  });
});
