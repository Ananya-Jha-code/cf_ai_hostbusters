// import_hostnames and start_sweep (DESIGN §15): what the model sends and
// what it gets back. Pure.
import { describe, expect, it } from "vitest";
import { ZWSP } from "./helpers/chars";
import type { ImportResult } from "../src/agent/import";
import {
  importToolResult,
  splitHostnameList,
  startSweepToolResult
} from "../src/ai/tool-results";
import { CHAT_IMPORT_MAX, TOOL_RESULT_MAX_CHARS } from "../src/config/limits";

describe("splitHostnameList", () => {
  it("splits on commas, semicolons, spaces and new lines, dropping empties", () => {
    expect(
      splitHostnameList(
        " a.example.com, b.example.org;c.example.net\n\n d.example.io  "
      )
    ).toEqual([
      "a.example.com",
      "b.example.org",
      "c.example.net",
      "d.example.io"
    ]);
  });
  it("nothing gives nothing", () => {
    expect(splitHostnameList(" ,\n ")).toEqual([]);
  });
});

describe("importToolResult", () => {
  it("counts, and one line per hostname with what happened", () => {
    const r: ImportResult = {
      ok: true,
      results: [
        {
          index: 0,
          ok: true,
          outcome: "created",
          id: 1,
          hostname: "a.example.com"
        },
        {
          index: 1,
          ok: true,
          outcome: "unchanged",
          id: 2,
          hostname: "b.example.org"
        },
        {
          index: 2,
          ok: false,
          error: "invalid-hostname",
          detail: "single-label"
        }
      ],
      counts: { created: 1, updated: 0, unchanged: 1, refused: 1 }
    };
    expect(
      importToolResult(r, ["a.example.com", "B.example.org", "churned"])
    ).toEqual({
      created: 1,
      unchanged: 1,
      refused: 1,
      note: "New rows have customer status unknown and are checked by the next sweep. Existing rows are left as they are.",
      results: [
        { hostname: "a.example.com", result: "created" },
        { hostname: "b.example.org", result: "unchanged" },
        {
          input: "churned",
          result: "refused",
          reason: "invalid-hostname",
          detail: "single-label"
        }
      ]
    });
  });

  it("a refusal of the whole request", () => {
    expect(importToolResult({ ok: false, error: "too-many-rows" }, [])).toEqual(
      {
        error: "too-many-rows"
      }
    );
  });

  it("long or invisible input is cleaned and capped in the echo", () => {
    const r: ImportResult = {
      ok: true,
      results: [
        {
          index: 0,
          ok: false,
          error: "invalid-hostname",
          detail: "invalid-characters"
        }
      ],
      counts: { created: 0, updated: 0, unchanged: 0, refused: 1 }
    };
    const out = importToolResult(r, [`a${ZWSP}${"x".repeat(300)}`]) as {
      results: { input: string }[];
    };
    expect(out.results[0].input).not.toContain(ZWSP);
    expect(out.results[0].input.length).toBeLessThanOrEqual(100);
  });

  it(`stays within ${TOOL_RESULT_MAX_CHARS} characters`, () => {
    const n = CHAT_IMPORT_MAX;
    const r: ImportResult = {
      ok: true,
      results: Array.from({ length: n }, (_, i) => ({
        index: i,
        ok: true as const,
        outcome: "created" as const,
        id: i + 1,
        hostname: `${"h".repeat(200)}-${i}.example.com`
      })),
      counts: { created: n, updated: 0, unchanged: 0, refused: 0 }
    };
    const out = importToolResult(r, []);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(
      TOOL_RESULT_MAX_CHARS
    );
    expect(out).toMatchObject({ created: n, results_truncated: true });
  });
});

describe("startSweepToolResult", () => {
  it("started says only that, never a result", () => {
    expect(
      startSweepToolResult({ status: "started", sweepId: 3, total: 4 })
    ).toEqual({
      status: "started",
      sweep_id: 3,
      hostnames: 4,
      note: "Checks run in the background. Classes are not known yet; call sweep_summary later."
    });
  });
  it("already running, halted, no settings, rate limited", () => {
    expect(
      startSweepToolResult({ status: "already-running", sweepId: 2 })
    ).toEqual({
      status: "already-running",
      sweep_id: 2
    });
    expect(startSweepToolResult({ status: "halted", sweepId: 3 })).toEqual({
      status: "halted",
      sweep_id: 3,
      detail:
        "A sweep was halted because many hostnames stopped routing at once. The user must acknowledge it in the app before a new sweep."
    });
    expect(startSweepToolResult({ status: "no-settings" })).toEqual({
      status: "no-settings",
      detail: "Save the settings (the provider's CNAME target) first."
    });
    expect(
      startSweepToolResult({ status: "rate-limited", retryAfterSeconds: 120 })
    ).toEqual({
      status: "rate-limited",
      retry_after_seconds: 120
    });
  });
});
