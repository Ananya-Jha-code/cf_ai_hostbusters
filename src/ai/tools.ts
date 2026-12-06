// The chat tools (DESIGN §15). Every tool acts on the agent's own SQLite,
// which belongs to one visitor, so a tool can only see that visitor's
// rows. Read tools change nothing. Results are shaped and capped in
// tool-results.ts.
//
// Input schemas are string-first (spike B): numbers are z.coerce.number()
// with both bounds, everything else a string or string enum, no booleans.
// tests/tool-schemas.test.ts walks every schema to keep it that way.
import { tool } from "ai";
import { z } from "zod";
import type { Db } from "../agent/db";
import {
  countHostnames,
  getLiveHostname,
  listChecks,
  listHostnames
} from "../agent/repo";
import { consumeRate } from "../agent/api";
import { importHostnames } from "../agent/import";
import { getSweep, latestSweepId } from "../agent/sweeps";
import {
  CHAT_IMPORT_MAX,
  CHAT_IMPORT_MAX_CHARS,
  GET_HISTORY_MAX,
  LIST_HOSTNAMES_MAX
} from "../config/limits";
import { normalizeHostname } from "../core/hostname";
import { StateSchema } from "../core/schemas";
import {
  explainFindingResult,
  historyResult,
  hostnameResult,
  importToolResult,
  listHostnamesResult,
  splitHostnameList,
  startSweepToolResult,
  sweepSummaryResult,
  type SweepStart
} from "./tool-results";

const HostnameArg = z
  .string()
  .min(1)
  .max(300)
  .describe("A hostname from the inventory, for example shop.example.com");

export const TOOL_INPUT_SCHEMAS = {
  list_hostnames: z.object({
    state: StateSchema.optional().describe(
      "Only hostnames in this state. Leave out for all."
    ),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(LIST_HOSTNAMES_MAX)
      .optional()
      .describe(`How many to return, 1 to ${LIST_HOSTNAMES_MAX}. Default 25.`)
  }),
  get_hostname: z.object({ hostname: HostnameArg }),
  get_history: z.object({
    hostname: HostnameArg,
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(GET_HISTORY_MAX)
      .optional()
      .describe(`How many recent checks, 1 to ${GET_HISTORY_MAX}. Default 5.`)
  }),
  sweep_summary: z.object({}),
  explain_finding: z.object({
    code: z
      .string()
      .min(1)
      .max(64)
      .describe("A finding code, for example CNAME_ELSEWHERE")
  }),
  // Strict: an extra argument such as customer_status is an error the
  // model sees, not something silently dropped (§15, §16.5).
  import_hostnames: z.strictObject({
    hostnames: z
      .string()
      .min(1)
      .max(CHAT_IMPORT_MAX_CHARS)
      .describe(
        `Bare hostnames the user typed, separated by commas or new lines. At most ${CHAT_IMPORT_MAX}.`
      )
  }),
  start_sweep: z.object({})
} as const;

export interface ToolDeps {
  db: Db;
  now: () => number;
}

export interface ChatToolDeps extends ToolDeps {
  /** SweepAgent.startSweep("model"), after the rate limit allowed it. */
  startSweep: () => Promise<Exclude<SweepStart, { status: "rate-limited" }>>;
  /** After a write the table shows (§11 state sync). */
  changed: () => void;
}

/**
 * Every chat tool (§15). The only two that change anything create
 * `unknown` rows from bare hostnames and start a sweep; none approves,
 * releases, cancels, keeps or edits (§16.5, tests/tool-allowlist.test.ts).
 */
export function buildChatTools(deps: ChatToolDeps) {
  const { db, now } = deps;
  return {
    ...buildReadTools(deps),

    import_hostnames: tool({
      description:
        "Add hostnames the user typed to the inventory, as new rows with customer status unknown. Cannot set or change a customer status, and leaves existing rows unchanged. Only when the user asks to add hostnames.",
      inputSchema: TOOL_INPUT_SCHEMAS.import_hostnames,
      execute: async ({ hostnames }) => {
        const inputs = splitHostnameList(hostnames);
        if (inputs.length === 0)
          return { error: "no-hostnames", detail: "the list was empty" };
        if (inputs.length > CHAT_IMPORT_MAX)
          return {
            error: "too-many-hostnames",
            detail: `at most ${CHAT_IMPORT_MAX} at a time; use the import box for more`
          };
        const result = importHostnames(
          db,
          inputs.map((hostname) => ({ hostname })),
          "model",
          now()
        );
        if (result.ok && result.counts.created > 0) deps.changed();
        return importToolResult(result, inputs);
      }
    }),

    start_sweep: tool({
      description:
        "Start a sweep that re-checks every hostname. Returns at once; the checks run in the background. Only when the user asks for a sweep.",
      inputSchema: TOOL_INPUT_SCHEMAS.start_sweep,
      execute: async () => {
        const limited = consumeRate(db, "sweep-start", now());
        if (!limited.allowed)
          return startSweepToolResult({
            status: "rate-limited",
            retryAfterSeconds: limited.retryAfterSeconds
          });
        return startSweepToolResult(await deps.startSweep());
      }
    })
  };
}

const NOT_FOUND = {
  error: "not-found",
  detail: "no hostname with that name in this inventory"
} as const;

/** The live row for a hostname the model typed, or null. */
function findRow(db: Db, text: string) {
  const n = normalizeHostname(text);
  return n.ok ? getLiveHostname(db, n.hostname) : null;
}

function buildReadTools({ db, now }: ToolDeps) {
  return {
    list_hostnames: tool({
      description:
        "List hostnames in the inventory with their state (the class after a check), customer status and whole days not routing. Optionally filter by state.",
      inputSchema: TOOL_INPUT_SCHEMAS.list_hostnames,
      execute: async ({ state, limit }) => {
        const page = listHostnames(db, {
          limit: limit ?? 25,
          ...(state !== undefined ? { state } : {})
        });
        return listHostnamesResult(
          page.items,
          countHostnames(db, state),
          now()
        );
      }
    }),

    get_hostname: tool({
      description:
        "One hostname's latest check: the decisive finding (the reason for routes_to_us and the class), supporting findings and DNS evidence. DNS text is quoted as untrusted_dns_text.",
      inputSchema: TOOL_INPUT_SCHEMAS.get_hostname,
      execute: async ({ hostname }) => {
        const row = findRow(db, hostname);
        if (row === null) return NOT_FOUND;
        return hostnameResult(row, listChecks(db, row.id)[0] ?? null, now());
      }
    }),

    get_history: tool({
      description:
        "One hostname's recent checks, newest first, each with its decisive finding code and what changed since the check before it.",
      inputSchema: TOOL_INPUT_SCHEMAS.get_history,
      execute: async ({ hostname, limit }) => {
        const row = findRow(db, hostname);
        if (row === null) return NOT_FOUND;
        return historyResult(row, listChecks(db, row.id), limit ?? 5);
      }
    }),

    sweep_summary: tool({
      description:
        "The latest sweep: whether it is running, finished or halted, and counts by class.",
      inputSchema: TOOL_INPUT_SCHEMAS.sweep_summary,
      execute: async () => {
        const id = latestSweepId(db);
        return sweepSummaryResult(id === null ? null : getSweep(db, id));
      }
    }),

    explain_finding: tool({
      description: "The fixed meaning of a finding code.",
      inputSchema: TOOL_INPUT_SCHEMAS.explain_finding,
      execute: async ({ code }) => explainFindingResult(code)
    })
  };
}
