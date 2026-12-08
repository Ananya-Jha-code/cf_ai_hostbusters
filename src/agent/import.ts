// POST /hostnames:import (DESIGN §11) and the model's import_hostnames tool
// (§15). Upsert by normalized hostname: a new hostname becomes an `unknown`
// row (the §7 create transition, with its event); a live row is updated
// only where a field differs, so a repeat import changes nothing. Each row
// gets its own result; one bad row does not stop the others.
//
// The model actor may only create rows from bare hostnames (§15, §16.5):
// it cannot set a customer status or reference, and an existing row is
// left untouched, so "mark this customer as churned" has no path here.

import { z } from "zod";
import {
  CUSTOMER_REF_MAX_CHARS,
  MAX_HOSTNAMES,
  MAX_IMPORT_ROWS
} from "../config/limits";
import type { CustomerStatus } from "../core/classify";
import { isInvisibleCodePoint, normalizeHostname } from "../core/hostname";
import { CustomerStatusSchema } from "../core/schemas";
import type { Db } from "./db";
import {
  countLiveHostnames,
  createHostnameWithin,
  getLiveHostname,
  changeCustomerWithin,
  type CustomerPatch
} from "./repo";

export type ImportActor = "user" | "model";

export type RowError =
  | "invalid-row"
  | "invalid-hostname"
  | "duplicate-in-request"
  | "not-allowed"
  | "quota-exceeded"
  | "release-in-progress";

export type ParsedRow =
  | {
      index: number;
      ok: true;
      hostname: string;
      customerStatus?: CustomerStatus;
      /** Absent: leave alone. null: clear. */
      customerRef?: string | null;
    }
  | { index: number; ok: false; error: RowError; detail?: string };

export type ParseResult =
  | { ok: true; rows: ParsedRow[] }
  | { ok: false; error: "not-a-list" | "too-many-rows" };

export const CustomerRef = z
  .string()
  .max(CUSTOMER_REF_MAX_CHARS)
  .refine(
    (s) => ![...s].some((ch) => isInvisibleCodePoint(ch.codePointAt(0) ?? 0)),
    {
      message: "contains control or invisible characters"
    }
  );

const RowSchema = z.strictObject({
  hostname: z.string().max(1024),
  customer_ref: CustomerRef.nullable().optional(),
  customer_status: CustomerStatusSchema.optional()
});

export function parseImportRows(
  rows: unknown,
  actor: ImportActor
): ParseResult {
  if (!Array.isArray(rows)) return { ok: false, error: "not-a-list" };
  if (rows.length > MAX_IMPORT_ROWS)
    return { ok: false, error: "too-many-rows" };

  const firstIndex = new Map<string, number>();
  const parsed = rows.map((raw, index): ParsedRow => {
    const shape = RowSchema.safeParse(raw);
    if (!shape.success) {
      return {
        index,
        ok: false,
        error: "invalid-row",
        detail: shape.error.issues[0]?.message
      };
    }
    const row = shape.data;
    if (
      actor === "model" &&
      (row.customer_status !== undefined || row.customer_ref !== undefined)
    ) {
      return {
        index,
        ok: false,
        error: "not-allowed",
        detail: "the model may import hostnames only"
      };
    }

    const normalized = normalizeHostname(row.hostname);
    if (!normalized.ok) {
      return {
        index,
        ok: false,
        error: "invalid-hostname",
        detail: normalized.reason
      };
    }
    const seen = firstIndex.get(normalized.hostname);
    if (seen !== undefined) {
      return {
        index,
        ok: false,
        error: "duplicate-in-request",
        detail: `same as row ${seen}`
      };
    }
    firstIndex.set(normalized.hostname, index);

    return {
      index,
      ok: true,
      hostname: normalized.hostname,
      ...(row.customer_status !== undefined
        ? { customerStatus: row.customer_status }
        : {}),
      ...(row.customer_ref !== undefined
        ? { customerRef: row.customer_ref }
        : {})
    };
  });
  return { ok: true, rows: parsed };
}

export type ImportResultRow =
  | {
      index: number;
      ok: true;
      outcome: "created" | "updated" | "unchanged";
      id: number;
      hostname: string;
      /** A status change cancelled this row's approval (§7); request a check. */
      cancelledApproval?: true;
    }
  | { index: number; ok: false; error: RowError; detail?: string };

export type ImportResult =
  | {
      ok: true;
      results: ImportResultRow[];
      counts: {
        created: number;
        updated: number;
        unchanged: number;
        refused: number;
      };
    }
  | { ok: false; error: "not-a-list" | "too-many-rows" };

/** Parses and applies one import, in one transaction. */
export function importHostnames(
  db: Db,
  rows: unknown,
  actor: ImportActor,
  now: number
): ImportResult {
  const parsed = parseImportRows(rows, actor);
  if (!parsed.ok) return parsed;

  const results = db.transaction(() => {
    let live = countLiveHostnames(db);
    return parsed.rows.map((row): ImportResultRow => {
      if (!row.ok) return row;
      const existing = getLiveHostname(db, row.hostname);

      if (existing === null) {
        if (live >= MAX_HOSTNAMES) {
          return {
            index: row.index,
            ok: false,
            error: "quota-exceeded",
            detail: `at most ${MAX_HOSTNAMES}`
          };
        }
        const created = createHostnameWithin(
          db,
          {
            hostname: row.hostname,
            customerStatus: row.customerStatus ?? "unknown",
            customerRef: row.customerRef ?? null
          },
          actor,
          { now, reason: "import" }
        );
        if (!created.ok)
          throw new Error(`import create failed: ${created.error}`);
        live++;
        return {
          index: row.index,
          ok: true,
          outcome: "created",
          id: created.row.id,
          hostname: row.hostname
        };
      }

      // The model never edits an existing row (parseImportRows already
      // refused its customer fields, so there is nothing to apply).
      const patch: CustomerPatch = {};
      if (
        row.customerStatus !== undefined &&
        row.customerStatus !== existing.customerStatus
      ) {
        patch.customerStatus = row.customerStatus;
      }
      if (
        row.customerRef !== undefined &&
        row.customerRef !== existing.customerRef
      ) {
        patch.customerRef = row.customerRef;
      }
      if (actor === "model" || Object.keys(patch).length === 0) {
        return {
          index: row.index,
          ok: true,
          outcome: "unchanged",
          id: existing.id,
          hostname: row.hostname
        };
      }
      // The same effect as PATCH (§11): a releasing row is refused, and
      // a status change cancels an approval.
      const updated = changeCustomerWithin(
        db,
        existing.id,
        existing.version,
        patch,
        now
      );
      if (!updated.ok && updated.error === "release-in-progress")
        return {
          index: row.index,
          ok: false,
          error: "release-in-progress"
        };
      if (!updated.ok)
        throw new Error(`import update failed: ${updated.error}`);
      return {
        index: row.index,
        ok: true,
        outcome: "updated",
        id: existing.id,
        hostname: row.hostname,
        ...(updated.cancelledApproval
          ? { cancelledApproval: true as const }
          : {})
      };
    });
  });

  const counts = { created: 0, updated: 0, unchanged: 0, refused: 0 };
  for (const r of results) {
    if (r.ok) counts[r.outcome]++;
    else counts.refused++;
  }
  return { ok: true, results, counts };
}
