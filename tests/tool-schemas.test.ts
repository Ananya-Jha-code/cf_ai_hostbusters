// DESIGN §15: tool input schemas are string-first. Spike B: Llama 3.3
// sends numbers as strings, and z.number() refused them. Numbers must be
// z.coerce.number() with both bounds; every other argument a string or a
// string enum; no booleans (z.coerce.boolean() turns "false" into true).
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { TOOL_INPUT_SCHEMAS } from "../src/ai/tools";

type Def = {
  type: string;
  coerce?: boolean;
  innerType?: z.ZodType;
  shape?: Record<string, z.ZodType>;
};
const defOf = (s: z.ZodType) =>
  (s as unknown as { _zod: { def: Def } })._zod.def;

/** Every leaf of an object schema, with its path, past optional/default. */
function leaves(schema: z.ZodType, path = ""): [string, z.ZodType][] {
  const def = defOf(schema);
  if (def.type === "optional" || def.type === "default")
    return leaves(def.innerType!, path);
  if (def.type === "object")
    return Object.entries(def.shape!).flatMap(([k, v]) =>
      leaves(v, path ? `${path}.${k}` : k)
    );
  return [[path, schema]];
}

const all = Object.entries(TOOL_INPUT_SCHEMAS).flatMap(([tool, schema]) =>
  leaves(schema).map(([path, leaf]) => [`${tool}.${path}`, leaf] as const)
);

describe("tool input schemas", () => {
  it("every tool has an object schema", () => {
    for (const schema of Object.values(TOOL_INPUT_SCHEMAS)) {
      expect(defOf(schema).type).toBe("object");
    }
  });

  it.each(all)(
    "%s is a string, a string enum or a bounded coerced number",
    (_path, leaf) => {
      const def = defOf(leaf);
      expect(["string", "enum", "number"]).toContain(def.type);
      if (def.type === "number") {
        expect(def.coerce).toBe(true);
        const n = leaf as unknown as {
          minValue: number | null;
          maxValue: number | null;
        };
        expect(Number.isFinite(n.minValue)).toBe(true);
        expect(Number.isFinite(n.maxValue)).toBe(true);
      }
    }
  );

  it("numbers sent as strings are accepted", () => {
    expect(TOOL_INPUT_SCHEMAS.list_hostnames.parse({ limit: "5" })).toEqual({
      limit: 5
    });
    expect(
      TOOL_INPUT_SCHEMAS.get_history.parse({
        hostname: "a.example.com",
        limit: "3"
      })
    ).toMatchObject({ limit: 3 });
  });

  it("out-of-range and non-numeric numbers are refused", () => {
    for (const limit of ["0", "1000", "abc", "2.5"]) {
      expect(
        TOOL_INPUT_SCHEMAS.list_hostnames.safeParse({ limit }).success
      ).toBe(false);
    }
  });
});
