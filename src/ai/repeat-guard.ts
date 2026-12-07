// The repeat guard (DESIGN §15). In the spike B rerun, "List 3 hostnames."
// made Llama 3.3 repeat list_hostnames {limit: 3} until the step limit,
// leaving no answer (spikes/README.md). Within one turn, an exact repeat
// of a call (same tool, same input after schema parsing, so "3" and 3 are
// the same) gets a fixed error result instead of running again, which
// tells the model to answer from what it has. Pure: one guarded set per
// turn, so a later turn may make the same call.

export const REPEAT_RESULT = {
  error: "repeat",
  detail: "You already have this result; answer from it."
} as const;

/** JSON with object keys sorted, so key order does not make a new call. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Any tool: `never` parameters accept every tool's execute signature. */
type AnyTool = {
  execute?: (input: never, options: never) => unknown;
};

type Execute = (input: unknown, options: unknown) => unknown;

/** The same tools, each answering an exact repeat with REPEAT_RESULT. */
export function guardRepeats<T extends Record<string, AnyTool>>(tools: T): T {
  const seen = new Set<string>();
  const out: Record<string, AnyTool> = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = t.execute as Execute | undefined;
    out[name] =
      execute === undefined
        ? t
        : {
            ...t,
            execute: (input: unknown, options: unknown) => {
              const key = `${name}:${stableJson(input)}`;
              if (seen.has(key)) return REPEAT_RESULT;
              seen.add(key);
              return execute(input, options);
            }
          };
  }
  return out as T;
}
