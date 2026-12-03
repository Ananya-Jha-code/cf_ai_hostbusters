// Smoke test for the Workers integration suite: the real SweepAgent starts
// in workerd with SQLite and no AI binding. Later M2 steps add the
// repository, CheckWorkflow, sweeps and REST tests here.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { SweepAgent } from "../../src/server";

describe("SweepAgent in workerd", () => {
  it("starts with SQLite storage and no AI binding", async () => {
    expect((env as { AI?: unknown }).AI).toBeUndefined();
    const stub = await getAgentByName(env.SweepAgent, "smoke");
    const result = await runInDurableObject(
      stub,
      (instance: SweepAgent, state) => ({
        name: instance.constructor.name,
        one: state.storage.sql.exec("SELECT 1 AS one").one().one
      })
    );
    expect(result).toEqual({ name: "SweepAgent", one: 1 });
  });
});
