// "Load sample data" (Milestone 3): settings and six real hostnames whose
// live DNS gives every class except suspect (which needs 7 days of not
// routing). The expected classes are checked against fixture evidence in
// tests/integration/sample.test.ts and were verified once against live DNS
// (DESIGN §19). Pure.
import { describe, expect, it, vi } from "vitest";
import { parseImportRows } from "../src/agent/import";
import { validateSettings } from "../src/core/settings";
import { HostnameClassSchema } from "../src/core/schemas";
import {
  isSampleRef,
  SAMPLE_NOTE,
  SAMPLE_ROWS,
  SAMPLE_SETTINGS
} from "../src/seed/sample";
import { ApiError, type Api } from "../src/ui/api";
import { loadSampleData } from "../src/ui/sample-data";

describe("the sample", () => {
  it("settings pass the server's validation", () => {
    expect(validateSettings(SAMPLE_SETTINGS)).toMatchObject({ ok: true });
  });

  it("rows pass the server's import parsing", () => {
    const r = parseImportRows(
      SAMPLE_ROWS.map(({ hostname, customer_status }) => ({
        hostname,
        customer_status
      })),
      "user"
    );
    expect(r.ok && r.rows.every((x) => x.ok)).toBe(true);
  });

  it("every row is marked as an example, and the note says so", () => {
    for (const r of SAMPLE_ROWS) expect(isSampleRef(r.customer_ref)).toBe(true);
    expect(isSampleRef("acct-1042")).toBe(false);
    expect(isSampleRef(null)).toBe(false);
    expect(SAMPLE_NOTE).toMatch(
      /public sites used as examples, not real customers/i
    );
  });

  it("covers every class but suspect, and a cannot_tell healthy", () => {
    const classes = new Set(SAMPLE_ROWS.map((r) => r.expect.class));
    for (const c of HostnameClassSchema.options) {
      if (c !== "suspect") expect(classes, c).toContain(c);
    }
    expect(
      SAMPLE_ROWS.some(
        (r) =>
          r.expect.class === "healthy" && r.expect.routesToUs === "cannot_tell"
      )
    ).toBe(true);
  });
});

function fakeApi(over: Partial<Record<keyof Api, unknown>> = {}) {
  const calls: string[] = [];
  const api = {
    getSettings: vi.fn(async () => {
      calls.push("getSettings");
      return { data: { settings: null }, etag: '"settings.0"' };
    }),
    putSettings: vi.fn(async (_s: unknown, ifMatch: string) => {
      calls.push(`putSettings ${ifMatch}`);
      return { data: { settings: {}, reset: 0 }, etag: '"settings.1"' };
    }),
    importHostnames: vi.fn(async (rows: unknown[]) => {
      calls.push(`import ${rows.length}`);
      return {
        data: {
          results: [],
          counts: { created: rows.length, updated: 0, unchanged: 0, refused: 0 }
        },
        etag: null
      };
    }),
    startSweep: vi.fn(async () => {
      calls.push("startSweep");
      return { data: { sweep_id: 1, total: 6 }, etag: null };
    }),
    ...over
  } as unknown as Api;
  return { api, calls };
}

describe("loadSampleData", () => {
  it("with no settings: save them, import the rows, start a sweep", async () => {
    const { api, calls } = fakeApi();
    const confirm = vi.fn(() => true);
    const r = await loadSampleData(api, confirm);
    expect(calls).toEqual([
      "getSettings",
      'putSettings "settings.0"',
      `import ${SAMPLE_ROWS.length}`,
      "startSweep"
    ]);
    expect(confirm).not.toHaveBeenCalled();
    expect(r).toEqual({
      ok: true,
      message: "Sample loaded: 6 created, 0 updated. Sweep 1 started."
    });
    const sent = (
      api.importHostnames as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0][0];
    expect(sent).toEqual(
      SAMPLE_ROWS.map(({ hostname, customer_status, customer_ref }) => ({
        hostname,
        customer_status,
        customer_ref
      }))
    );
  });

  it("other settings already saved: asks first, and stops on no", async () => {
    const { api, calls } = fakeApi({
      getSettings: vi.fn(async () => ({
        data: { settings: { saas_target: "mine.example.com", apex_ips: [] } },
        etag: '"settings.4"'
      }))
    });
    const r = await loadSampleData(api, () => false);
    expect(calls).toEqual([]);
    expect(r).toEqual({ ok: false, message: "Nothing changed." });
  });

  it("other settings already saved and the user agrees: uses their ETag", async () => {
    const { api, calls } = fakeApi({
      getSettings: vi.fn(async () => ({
        data: { settings: { saas_target: "mine.example.com", apex_ips: [] } },
        etag: '"settings.4"'
      }))
    });
    await loadSampleData(api, () => true);
    expect(calls[0]).toBe('putSettings "settings.4"');
  });

  it("the sample settings already saved: no question", async () => {
    const confirm = vi.fn(() => false);
    const { api } = fakeApi({
      getSettings: vi.fn(async () => ({
        data: {
          settings: {
            saas_target: SAMPLE_SETTINGS.saas_target,
            apex_ips: SAMPLE_SETTINGS.apex_ips
          }
        },
        etag: '"settings.2"'
      }))
    });
    expect((await loadSampleData(api, confirm)).ok).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("a sweep already running is fine", async () => {
    const { api } = fakeApi({
      startSweep: vi.fn(async () => {
        throw new ApiError(409, {
          detail: "a sweep is running",
          reason: "sweep-running",
          sweep_id: 7
        });
      })
    });
    expect(await loadSampleData(api, () => true)).toEqual({
      ok: true,
      message:
        "Sample loaded: 6 created, 0 updated. Sweep 7 is already running."
    });
  });

  it("any other failure is reported, with the step", async () => {
    const { api } = fakeApi({
      importHostnames: vi.fn(async () => {
        throw new ApiError(413, { detail: "too large" });
      })
    });
    expect(await loadSampleData(api, () => true)).toEqual({
      ok: false,
      message: "Import failed: too large"
    });
  });
});
