// Schema and repository on real Durable Object SQLite (DESIGN §7, §10),
// run inside SweepAgent so the SDK's own tables are there too. Times are
// bound from JS (SQLite's clock functions ignore the test clock).
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { storageDb, type Db } from "../../src/agent/db";
import {
  applyTransition,
  bumpGeneration,
  countLiveHostnames,
  createHostname,
  getHostname,
  getSettings,
  insertCheck,
  latestEvidenceCheck,
  listChecks,
  listEvents,
  listHostnames,
  pruneChecks,
  putSettings,
  setCheckFields,
  updateCustomer,
  type NewCheck
} from "../../src/agent/repo";
import { migrate, SCHEMA_VERSION } from "../../src/agent/schema";
import type { SweepAgent } from "../../src/server";

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

/** Runs `fn` against the storage of a fresh SweepAgent. */
async function withDb<R>(
  name: string,
  fn: (db: Db, storage: DurableObjectStorage) => R
): Promise<R> {
  const stub = await getAgentByName(env.SweepAgent, name);
  return runInDurableObject(stub, (_agent: SweepAgent, state) =>
    fn(storageDb(state.storage), state.storage)
  );
}

function create(db: Db, hostname: string, now = T0) {
  const r = createHostname(
    db,
    { hostname, customerStatus: "churned", customerRef: null },
    "user",
    {
      now,
      reason: "import"
    }
  );
  if (!r.ok) throw new Error(`setup: ${r.error}`);
  return r.row;
}

function check(
  hostnameId: number,
  generation: number,
  at: number,
  extra: Partial<NewCheck> = {}
): NewCheck {
  return {
    hostnameId,
    generation,
    sweepId: null,
    startedAt: at,
    finishedAt: at + 1,
    outcome: "evidence",
    class: "abandoned",
    routesToUs: "no",
    rule: "nxdomain",
    evidenceJson: "{}",
    findingsJson: "[]",
    ...extra
  };
}

const tableNames = (db: Db) =>
  db
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid"
    )
    .map((r) => r.name);

describe("schema", () => {
  it("is migrated on start, before the SDK's tables", async () => {
    await withDb("schema-order", (db) => {
      const names = tableNames(db);
      for (const t of [
        "hb_schema_version",
        "settings",
        "hostnames",
        "checks",
        "sweeps",
        "sweep_items",
        "events"
      ]) {
        expect(names).toContain(t);
      }
      const ours = names.indexOf("hb_schema_version");
      const sdk = names.findIndex(
        (n) => n.startsWith("cf_") || n.startsWith("chat_sdk_")
      );
      expect(sdk).toBeGreaterThan(-1);
      expect(ours).toBeLessThan(sdk);
      expect(db.exec("SELECT version FROM hb_schema_version")).toEqual([
        { version: SCHEMA_VERSION }
      ]);
    });
  });

  it("migrating again changes nothing", async () => {
    await withDb("schema-twice", (db) => {
      const before = tableNames(db);
      migrate(db);
      migrate(db);
      expect(tableNames(db)).toEqual(before);
    });
  });

  it("CHECK constraints refuse bad stored values", async () => {
    await withDb("schema-check", (db) => {
      const row = create(db, "shop.customer-one.com");
      expect(() =>
        db.exec("UPDATE hostnames SET state = 'deleted' WHERE id = ?", row.id)
      ).toThrow(/CHECK/);
      expect(() =>
        db.exec(
          "UPDATE hostnames SET customer_status = 'gone' WHERE id = ?",
          row.id
        )
      ).toThrow(/CHECK/);
      expect(() =>
        insertCheck(
          db,
          check(row.id, 0, T0, { outcome: "evidence", class: null })
        )
      ).toThrow(/CHECK/);
    });
  });
});

describe("hostnames", () => {
  it("a new row is unknown, version 1, generation 0, with a create event", async () => {
    await withDb("create", (db) => {
      const row = create(db, "shop.customer-one.com");
      expect(row).toMatchObject({
        state: "unknown",
        version: 1,
        generation: 0,
        createdAt: T0
      });
      expect(listEvents(db, row.id)).toMatchObject([
        {
          fromState: null,
          toState: "unknown",
          actor: "user",
          reason: "import",
          checkId: null,
          at: T0
        }
      ]);
    });
  });

  it("one live row per hostname; a released row frees the name", async () => {
    await withDb("unique-live", (db) => {
      const first = create(db, "shop.customer-one.com");
      const dup = createHostname(
        db,
        {
          hostname: "shop.customer-one.com",
          customerStatus: "active",
          customerRef: null
        },
        "user",
        { now: T0, reason: "import" }
      );
      expect(dup).toMatchObject({ ok: false, error: "duplicate" });

      const gone = applyTransition(db, first.id, "released", "system", first, {
        now: T0 + 1,
        reason: "gone-upstream"
      });
      expect(gone.ok).toBe(true);
      const again = create(db, "shop.customer-one.com", T0 + 2);
      expect(again).toMatchObject({
        state: "unknown",
        version: 1,
        generation: 0
      });
      expect(again.id).not.toBe(first.id);
      expect(countLiveHostnames(db)).toBe(1);
    });
  });

  it("the model may create a row; the schedule may not", async () => {
    await withDb("create-actor", (db) => {
      const byModel = createHostname(
        db,
        {
          hostname: "a.customer-one.com",
          customerStatus: "unknown",
          customerRef: null
        },
        "model",
        { now: T0, reason: "import" }
      );
      expect(byModel.ok).toBe(true);
      const bySchedule = createHostname(
        db,
        {
          hostname: "b.customer-one.com",
          customerStatus: "unknown",
          customerRef: null
        },
        "schedule",
        { now: T0, reason: "import" }
      );
      expect(bySchedule).toMatchObject({
        ok: false,
        error: "invalid-transition"
      });
      expect(countLiveHostnames(db)).toBe(1);
    });
  });
});

describe("applyTransition: compare-and-set plus one event, in one transaction", () => {
  it("a hit bumps the version and writes exactly one event with its check id", async () => {
    await withDb("cas-hit", (db) => {
      const row = create(db, "shop.customer-one.com");
      const checkId = insertCheck(db, check(row.id, 0, T0))!;
      const r = applyTransition(db, row.id, "abandoned", "system", row, {
        now: T0 + 5,
        reason: "check",
        checkId
      });
      expect(r).toMatchObject({
        ok: true,
        noop: false,
        row: { state: "abandoned", version: 2, updatedAt: T0 + 5 }
      });
      const events = listEvents(db, row.id);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        fromState: "unknown",
        toState: "abandoned",
        actor: "system",
        checkId,
        at: T0 + 5
      });
    });
  });

  it.each([
    ["stale version", { version: 9 }],
    ["old generation", { generation: 5 }],
    ["wrong state", { state: "healthy" as const }]
  ])("%s: nothing is written", async (_label, wrong) => {
    await withDb(`cas-stale-${_label}`, (db) => {
      const row = create(db, "shop.customer-one.com");
      const checkId = insertCheck(db, check(row.id, 0, T0))!;
      const r = applyTransition(
        db,
        row.id,
        "abandoned",
        "system",
        { ...row, ...wrong },
        { now: T0 + 5, reason: "check", checkId }
      );
      expect(r).toMatchObject({ ok: false, error: "stale" });
      expect(getHostname(db, row.id)).toEqual(row);
      expect(listEvents(db, row.id)).toHaveLength(1);
    });
  });

  it("an invalid transition writes nothing", async () => {
    await withDb("cas-invalid", (db) => {
      const row = create(db, "shop.customer-one.com");
      // §16.5: the model has no path to approved.
      const r = applyTransition(db, row.id, "approved", "model", row, {
        now: T0,
        reason: "x",
        checkId: 1,
        releaseAfter: T0
      });
      expect(r).toMatchObject({ ok: false, error: "invalid-transition" });
      expect(getHostname(db, row.id)).toEqual(row);
      expect(listEvents(db, row.id)).toHaveLength(1);
    });
  });

  it("a no-op writes nothing: same class again", async () => {
    await withDb("cas-noop", (db) => {
      const row = create(db, "shop.customer-one.com");
      const c1 = insertCheck(db, check(row.id, 0, T0))!;
      const first = applyTransition(db, row.id, "abandoned", "system", row, {
        now: T0,
        reason: "check",
        checkId: c1
      });
      if (!first.ok) throw new Error("setup");
      const r = applyTransition(db, row.id, "abandoned", "system", first.row, {
        now: T0 + 9,
        reason: "check",
        checkId: c1
      });
      expect(r).toMatchObject({ ok: true, noop: true });
      expect(getHostname(db, row.id)).toEqual(first.row);
      expect(listEvents(db, row.id)).toHaveLength(2);
    });
  });

  it("an unknown id is not-found", async () => {
    await withDb("cas-missing", (db) => {
      expect(
        applyTransition(
          db,
          999,
          "healthy",
          "system",
          { generation: 0, state: "unknown", version: 1 },
          { now: T0, reason: "check", checkId: 1 }
        )
      ).toMatchObject({ ok: false, error: "not-found" });
    });
  });

  it("rolls back the update when the event insert fails", async () => {
    await withDb("cas-rollback", (db) => {
      const row = create(db, "shop.customer-one.com");
      const checkId = insertCheck(db, check(row.id, 0, T0))!;
      const failing: Db = {
        exec: (sql, ...params) => {
          if (/^\s*INSERT INTO events/i.test(sql))
            throw new Error("event insert failed");
          return db.exec(sql, ...params);
        },
        transaction: (fn) => db.transaction(fn)
      };
      expect(() =>
        applyTransition(failing, row.id, "abandoned", "system", row, {
          now: T0 + 5,
          reason: "check",
          checkId
        })
      ).toThrow(/event insert failed/);
      expect(getHostname(db, row.id)).toEqual(row);
      expect(listEvents(db, row.id)).toHaveLength(1);
    });
  });
});

describe("field updates that are not state changes", () => {
  it("bumpGeneration: compare-and-set on generation, sets check_requested_at, keeps version", async () => {
    await withDb("bump", (db) => {
      const row = create(db, "shop.customer-one.com");
      expect(bumpGeneration(db, row.id, 0, T0 + 1)).toBe(1);
      expect(bumpGeneration(db, row.id, 0, T0 + 2)).toBeNull(); // stale
      expect(getHostname(db, row.id)).toMatchObject({
        generation: 1,
        version: 1,
        state: "unknown",
        checkRequestedAt: T0 + 1
      });
    });
  });

  it("bumpGeneration refuses a released row", async () => {
    await withDb("bump-released", (db) => {
      const row = create(db, "shop.customer-one.com");
      applyTransition(db, row.id, "released", "system", row, {
        now: T0,
        reason: "gone-upstream"
      });
      expect(bumpGeneration(db, row.id, 0, T0 + 1)).toBeNull();
    });
  });

  it("updateCustomer: compare-and-set on version; a status change bumps generation and version", async () => {
    await withDb("customer", (db) => {
      const row = create(db, "shop.customer-one.com");
      const r = updateCustomer(
        db,
        row.id,
        1,
        { customerStatus: "active" },
        T0 + 1
      );
      expect(r).toMatchObject({
        ok: true,
        row: {
          customerStatus: "active",
          generation: 1,
          version: 2,
          state: "unknown",
          // A new generation marks a check as due.
          checkRequestedAt: T0 + 1
        }
      });
      expect(
        updateCustomer(db, row.id, 1, { customerRef: "x" }, T0 + 2)
      ).toMatchObject({ ok: false, error: "stale" });

      // A reference change alone does not start a new generation.
      const ref = updateCustomer(
        db,
        row.id,
        2,
        { customerRef: "cus_9" },
        T0 + 3
      );
      expect(ref).toMatchObject({
        ok: true,
        row: { customerRef: "cus_9", generation: 1, version: 3 }
      });
      expect(listEvents(db, row.id)).toHaveLength(1); // not state changes
    });
  });

  it("setCheckFields: compare-and-set on generation, no version bump", async () => {
    await withDb("check-fields", (db) => {
      const row = create(db, "shop.customer-one.com");
      const fields = {
        routesToUs: "no" as const,
        notRoutingSince: T0,
        consecutiveDnsErrors: 0,
        lastCheckedAt: T0 + 4
      };
      expect(setCheckFields(db, row.id, 0, fields, T0 + 4)).toBe(true);
      expect(setCheckFields(db, row.id, 3, fields, T0 + 5)).toBe(false);
      expect(getHostname(db, row.id)).toMatchObject({
        routesToUs: "no",
        notRoutingSince: T0,
        lastCheckedAt: T0 + 4,
        version: 1
      });
    });
  });
});

describe("checks", () => {
  it("one check per generation: a duplicate returns null and writes nothing", async () => {
    await withDb("check-dup", (db) => {
      const row = create(db, "shop.customer-one.com");
      expect(insertCheck(db, check(row.id, 0, T0))).toBeTypeOf("number");
      expect(
        insertCheck(db, check(row.id, 0, T0 + 1, { class: "healthy" }))
      ).toBeNull();
      expect(listChecks(db, row.id)).toHaveLength(1);
    });
  });

  it("latestEvidenceCheck skips dns_error checks", async () => {
    await withDb("check-latest", (db) => {
      const row = create(db, "shop.customer-one.com");
      const a = insertCheck(db, check(row.id, 0, T0))!;
      insertCheck(
        db,
        check(row.id, 1, T0 + 1, {
          outcome: "dns_error",
          class: null,
          routesToUs: null,
          rule: null
        })
      );
      expect(latestEvidenceCheck(db, row.id)?.id).toBe(a);
      expect(latestEvidenceCheck(db, 999)).toBeNull();
    });
  });

  // §10 pruning and guarantee 7: the evidence behind a state change survives.
  it("pruning keeps the newest 30 unreferenced checks plus every referenced one", async () => {
    await withDb("prune", (db) => {
      const row = create(db, "shop.customer-one.com");
      const ids: number[] = [];
      for (let g = 0; g < 40; g++)
        ids.push(insertCheck(db, check(row.id, g, T0 + g))!);
      // The oldest check justified a state change.
      db.exec(
        "INSERT INTO events (hostname_id, generation, from_state, to_state, actor, reason, check_id, at) VALUES (?, 0, 'unknown', 'abandoned', 'system', 'check', ?, ?)",
        row.id,
        ids[0],
        T0
      );

      expect(pruneChecks(db, row.id, 30)).toBe(9);
      const kept = listChecks(db, row.id)
        .map((c) => c.id)
        .sort((a, b) => a - b);
      expect(kept).toEqual([ids[0], ...ids.slice(10)]);
      expect(pruneChecks(db, row.id, 30)).toBe(0);
    });
  });

  it("pruning only touches the given hostname", async () => {
    await withDb("prune-scope", (db) => {
      const a = create(db, "a.customer-one.com");
      const b = create(db, "b.customer-one.com");
      for (let g = 0; g < 5; g++) {
        insertCheck(db, check(a.id, g, T0 + g));
        insertCheck(db, check(b.id, g, T0 + g));
      }
      expect(pruneChecks(db, a.id, 2)).toBe(3);
      expect(listChecks(db, b.id)).toHaveLength(5);
    });
  });
});

describe("listHostnames: cursor paging", () => {
  it("returns every row exactly once, including rows with the same created_at", async () => {
    await withDb("paging", (db) => {
      const created: number[] = [];
      for (let i = 0; i < 11; i++)
        created.push(
          create(db, `h${i}.customer-one.com`, T0 + Math.floor(i / 3)).id
        );

      const seen: number[] = [];
      let after = undefined;
      for (let page = 0; page < 10; page++) {
        const r = listHostnames(db, { limit: 4, after });
        seen.push(...r.items.map((h) => h.id));
        if (r.next === null) break;
        after = r.next;
      }
      expect(seen).toEqual(created);
    });
  });

  it("filters by state", async () => {
    await withDb("paging-state", (db) => {
      const a = create(db, "a.customer-one.com");
      create(db, "b.customer-one.com");
      applyTransition(db, a.id, "released", "system", a, {
        now: T0,
        reason: "gone-upstream"
      });
      expect(
        listHostnames(db, { limit: 10, state: "released" }).items.map(
          (h) => h.id
        )
      ).toEqual([a.id]);
      expect(
        listHostnames(db, { limit: 10, state: "unknown" }).items
      ).toHaveLength(1);
    });
  });
});

describe("settings", () => {
  const S = {
    saasTarget: "customers.saas-provider.com",
    apexIps: ["4.236.95.112"],
    graceDaysAbandoned: 7,
    graceDaysCaptive: 1,
    demoMode: true,
    inventorySource: "manual" as const
  };

  it("first write needs no version; later writes compare-and-set on it", async () => {
    await withDb("settings", (db) => {
      expect(getSettings(db)).toBeNull();
      expect(putSettings(db, S, null, T0)).toEqual({ ok: true, version: 1 });
      expect(putSettings(db, S, null, T0)).toEqual({ ok: false });
      expect(putSettings(db, { ...S, graceDaysCaptive: 3 }, 1, T0 + 1)).toEqual(
        { ok: true, version: 2 }
      );
      expect(putSettings(db, S, 1, T0 + 2)).toEqual({ ok: false });
      expect(getSettings(db)).toEqual({
        ...S,
        graceDaysCaptive: 3,
        version: 2,
        updatedAt: T0 + 1
      });
    });
  });
});
