// DESIGN §8, the `manual` adapter: the operator's own list, kept in the
// hostnames table. Its "upstream" is the inventory_removed_at column.
//
// release() marks the hostname removed from that list and nothing else.
// It never changes the row's state: only transition() does that (§16.1),
// when the release is recorded (ReleaseWorkflow, Milestone 4). confirmGone
// reads the same column, so the manual adapter behaves like the real one:
// remove upstream, confirm, then record.

import { decodeCursor, encodeCursor } from "../core/cursor";
import type { Db } from "../agent/db";
import type { Inventory, InventoryItem } from "./types";

const DEFAULT_PAGE = 100;

interface ListedRow {
  id: number;
  hostname: string;
  created_at: number;
}

export function manualInventory(db: Db, now: () => number): Inventory {
  /** The row an item names, checking the hostname matches its ref. */
  function rowFor(
    item: InventoryItem
  ): { id: number; removed: boolean } | null {
    const id = Number(item.ref);
    if (!Number.isSafeInteger(id) || id < 0)
      throw new Error("manual inventory ref is not a row id");
    const row = db.exec<{
      id: number;
      hostname: string;
      inventory_removed_at: number | null;
    }>(
      "SELECT id, hostname, inventory_removed_at FROM hostnames WHERE id = ?",
      id
    )[0];
    if (row === undefined) return null;
    if (row.hostname !== item.hostname)
      throw new Error("manual inventory ref names a different hostname");
    return { id: row.id, removed: row.inventory_removed_at !== null };
  }

  return {
    simulated: true,

    async list(cursor, limit = DEFAULT_PAGE) {
      const after = cursor === undefined ? null : decodeCursor(cursor);
      if (after !== null && !after.ok)
        throw new Error("invalid manual inventory cursor");
      const rows = db.exec<ListedRow>(
        `SELECT id, hostname, created_at FROM hostnames
          WHERE state <> 'released' AND inventory_removed_at IS NULL
            ${after === null ? "" : "AND (created_at > ? OR (created_at = ? AND id > ?))"}
          ORDER BY created_at, id LIMIT ?`,
        ...(after === null
          ? []
          : [after.cursor.createdAt, after.cursor.createdAt, after.cursor.id]),
        limit + 1
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({ hostname: r.hostname, ref: String(r.id) })),
        ...(rows.length > limit && last !== undefined
          ? { next: encodeCursor({ createdAt: last.created_at, id: last.id }) }
          : {})
      };
    },

    async release(item) {
      const row = rowFor(item);
      if (row === null || row.removed) return "already_gone";
      const updated = db.exec(
        "UPDATE hostnames SET inventory_removed_at = ? WHERE id = ? AND inventory_removed_at IS NULL RETURNING id",
        now(),
        row.id
      );
      return updated.length === 1 ? "released" : "already_gone";
    },

    async confirmGone(item) {
      const row = rowFor(item);
      return row === null || row.removed;
    }
  };
}
