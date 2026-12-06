// Import (DESIGN §11, §15) and the manual inventory adapter (§8) on real
// Durable Object SQLite.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { storageDb, type Db } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import {
  applyTransition,
  countLiveHostnames,
  getHostname,
  getLiveHostname,
  listEvents
} from "../../src/agent/repo";
import { manualInventory } from "../../src/inventory/manual";
import type { SweepAgent } from "../../src/server";

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

async function withDb<R>(
  name: string,
  fn: (db: Db) => R | Promise<R>
): Promise<R> {
  const stub = await getAgentByName(env.SweepAgent, name);
  return runInDurableObject(stub, (_a: SweepAgent, state) =>
    fn(storageDb(state.storage))
  );
}

function imported(
  db: Db,
  rows: unknown[],
  actor: "user" | "model" = "user",
  now = T0
) {
  const r = importHostnames(db, rows, actor, now);
  if (!r.ok) throw new Error(`setup: ${r.error}`);
  return r;
}

describe("import", () => {
  it("creates unknown rows with a create event each", async () => {
    await withDb("import-create", (db) => {
      const r = imported(db, [
        {
          hostname: "a.customer-one.com",
          customer_status: "churned",
          customer_ref: "cus_1"
        },
        { hostname: "b.customer-one.com" }
      ]);
      expect(r.results.map((x) => x.ok && x.outcome)).toEqual([
        "created",
        "created"
      ]);
      expect(r.counts).toEqual({
        created: 2,
        updated: 0,
        unchanged: 0,
        refused: 0
      });

      const a = getLiveHostname(db, "a.customer-one.com")!;
      expect(a).toMatchObject({
        state: "unknown",
        customerStatus: "churned",
        customerRef: "cus_1",
        version: 1
      });
      expect(getLiveHostname(db, "b.customer-one.com")).toMatchObject({
        customerStatus: "unknown",
        customerRef: null
      });
      expect(listEvents(db, a.id)).toMatchObject([
        { toState: "unknown", actor: "user", reason: "import" }
      ]);
    });
  });

  it("a repeat import of equal values changes nothing", async () => {
    await withDb("import-repeat", (db) => {
      const rows = [
        {
          hostname: "a.customer-one.com",
          customer_status: "churned",
          customer_ref: "cus_1"
        }
      ];
      imported(db, rows);
      const before = getLiveHostname(db, "a.customer-one.com")!;
      const r = imported(db, rows, "user", T0 + 1000);
      expect(r.results[0]).toMatchObject({
        ok: true,
        outcome: "unchanged",
        id: before.id
      });
      expect(getLiveHostname(db, "a.customer-one.com")).toEqual(before);
      expect(listEvents(db, before.id)).toHaveLength(1);
    });
  });

  it("an omitted field leaves the stored value alone", async () => {
    await withDb("import-omit", (db) => {
      imported(db, [
        {
          hostname: "a.customer-one.com",
          customer_status: "churned",
          customer_ref: "cus_1"
        }
      ]);
      const r = imported(db, [{ hostname: "a.customer-one.com" }]);
      expect(r.results[0]).toMatchObject({ ok: true, outcome: "unchanged" });
      expect(getLiveHostname(db, "a.customer-one.com")).toMatchObject({
        customerStatus: "churned",
        customerRef: "cus_1"
      });
    });
  });

  it("a status change bumps version and generation; a ref change only the version", async () => {
    await withDb("import-update", (db) => {
      imported(db, [
        { hostname: "a.customer-one.com", customer_status: "active" }
      ]);
      imported(
        db,
        [{ hostname: "a.customer-one.com", customer_status: "churned" }],
        "user",
        T0 + 1
      );
      expect(getLiveHostname(db, "a.customer-one.com")).toMatchObject({
        customerStatus: "churned",
        version: 2,
        generation: 1,
        state: "unknown"
      });
      const r = imported(
        db,
        [{ hostname: "a.customer-one.com", customer_ref: "cus_9" }],
        "user",
        T0 + 2
      );
      expect(r.results[0]).toMatchObject({ ok: true, outcome: "updated" });
      expect(getLiveHostname(db, "a.customer-one.com")).toMatchObject({
        customerRef: "cus_9",
        version: 3,
        generation: 1
      });
    });
  });

  it("refused rows do not stop the others", async () => {
    await withDb("import-mixed", (db) => {
      const r = imported(db, [
        { hostname: "*.customer-one.com" },
        { hostname: "ok.customer-one.com" },
        { nope: 1 }
      ]);
      expect(r.results.map((x) => (x.ok ? x.outcome : x.error))).toEqual([
        "invalid-hostname",
        "created",
        "invalid-row"
      ]);
      expect(r.counts).toEqual({
        created: 1,
        updated: 0,
        unchanged: 0,
        refused: 2
      });
    });
  });

  it("enforces the 200-hostname quota on new rows only", async () => {
    await withDb("import-quota", (db) => {
      imported(
        db,
        Array.from({ length: 199 }, (_, i) => ({
          hostname: `h${i}.customer-one.com`
        }))
      );
      const r = imported(db, [
        { hostname: "h0.customer-one.com", customer_status: "churned" }, // an update at quota is fine
        { hostname: "new1.customer-one.com" },
        { hostname: "new2.customer-one.com" }
      ]);
      expect(r.results.map((x) => (x.ok ? x.outcome : x.error))).toEqual([
        "updated",
        "created",
        "quota-exceeded"
      ]);
      expect(countLiveHostnames(db)).toBe(200);
    });
  });

  it("a released hostname can be imported again as a new row", async () => {
    await withDb("import-after-release", (db) => {
      imported(db, [{ hostname: "a.customer-one.com" }]);
      const old = getLiveHostname(db, "a.customer-one.com")!;
      applyTransition(db, old.id, "released", "system", old, {
        now: T0,
        reason: "gone-upstream"
      });
      const r = imported(
        db,
        [{ hostname: "a.customer-one.com" }],
        "user",
        T0 + 1
      );
      expect(r.results[0]).toMatchObject({ ok: true, outcome: "created" });
      expect(getLiveHostname(db, "a.customer-one.com")!.id).not.toBe(old.id);
    });
  });

  it("the model creates unknown rows and changes nothing that exists", async () => {
    await withDb("import-model", (db) => {
      imported(db, [
        { hostname: "a.customer-one.com", customer_status: "active" }
      ]);
      const before = getLiveHostname(db, "a.customer-one.com")!;
      const r = imported(
        db,
        [
          { hostname: "a.customer-one.com" },
          { hostname: "b.customer-one.com" }
        ],
        "model"
      );
      expect(r.results.map((x) => x.ok && x.outcome)).toEqual([
        "unchanged",
        "created"
      ]);
      expect(getLiveHostname(db, "a.customer-one.com")).toEqual(before);
      const b = getLiveHostname(db, "b.customer-one.com")!;
      expect(b).toMatchObject({ customerStatus: "unknown", state: "unknown" });
      expect(listEvents(db, b.id)).toMatchObject([
        { actor: "model", reason: "import" }
      ]);
    });
  });

  it("refuses a request over 200 rows as a whole", async () => {
    await withDb("import-too-many", (db) => {
      const rows = Array.from({ length: 201 }, (_, i) => ({
        hostname: `h${i}.customer-one.com`
      }));
      expect(importHostnames(db, rows, "user", T0)).toEqual({
        ok: false,
        error: "too-many-rows"
      });
      expect(countLiveHostnames(db)).toBe(0);
    });
  });
});

describe("manual inventory adapter", () => {
  it("lists live rows that are still in the inventory, paged", async () => {
    await withDb("manual-list", async (db) => {
      imported(
        db,
        Array.from({ length: 5 }, (_, i) => ({
          hostname: `h${i}.customer-one.com`
        }))
      );
      const inv = manualInventory(db, () => T0);
      const first = await inv.list();
      expect(first.items).toHaveLength(5);
      expect(first.items[0]).toEqual({
        hostname: "h0.customer-one.com",
        ref: expect.any(String)
      });

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) {
        const page = await inv.list(cursor, 2);
        seen.push(...page.items.map((x) => x.hostname));
        if (page.next === undefined) break;
        cursor = page.next;
      }
      expect(seen).toEqual(first.items.map((x) => x.hostname));
    });
  });

  // §8 and §16.1: release removes the hostname from the manual inventory
  // only. The row's state changes later, through transition(), when the
  // release is recorded (Milestone 4).
  it("release is simulated: it marks the inventory, never the row's state", async () => {
    await withDb("manual-release", async (db) => {
      imported(db, [{ hostname: "a.customer-one.com" }]);
      const row = getLiveHostname(db, "a.customer-one.com")!;
      const inv = manualInventory(db, () => T0 + 7);
      expect(inv.simulated).toBe(true);
      const [item] = (await inv.list()).items;

      expect(await inv.confirmGone(item)).toBe(false);
      expect(await inv.release(item, row.generation)).toBe("released");
      expect(await inv.release(item, row.generation)).toBe("already_gone");
      expect(await inv.confirmGone(item)).toBe(true);

      const after = getHostname(db, row.id)!;
      expect(after).toMatchObject({
        state: "unknown",
        version: 1,
        inventoryRemovedAt: T0 + 7
      });
      expect(listEvents(db, row.id)).toHaveLength(1);
      expect((await inv.list()).items).toEqual([]);
    });
  });

  it("an item that does not exist is already gone", async () => {
    await withDb("manual-missing", async (db) => {
      const inv = manualInventory(db, () => T0);
      const item = { hostname: "x.customer-one.com", ref: "999" };
      expect(await inv.release(item, 0)).toBe("already_gone");
      expect(await inv.confirmGone(item)).toBe(true);
    });
  });

  it("an item whose ref names a different hostname is refused", async () => {
    await withDb("manual-mismatch", async (db) => {
      imported(db, [{ hostname: "a.customer-one.com" }]);
      const [item] = (await manualInventory(db, () => T0).list()).items;
      const inv = manualInventory(db, () => T0);
      await expect(
        inv.release({ ...item, hostname: "b.customer-one.com" }, 0)
      ).rejects.toThrow();
    });
  });
});
