// Query parsing at the edge (DESIGN §11). Strict: unknown or repeated
// parameters are refused. Cursors are opaque; one that does not decode is
// invalid-cursor.

import { z } from "zod";
import { decodeCursor, type Cursor } from "../core/cursor";
import { StateSchema } from "../core/schemas";
import type { State } from "../core/transition";

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 100;

export type QueryResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      problem: "invalid-request" | "invalid-cursor";
      detail: string;
      errors?: { field: string; code: string; detail?: string }[];
    };

const Limit = z
  .string()
  .regex(/^[1-9][0-9]{0,2}$/, "a whole number")
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_PAGE));

function single(
  query: URLSearchParams,
  allowed: readonly string[]
): QueryResult<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of new Set(query.keys())) {
    if (!allowed.includes(key)) {
      return {
        ok: false,
        problem: "invalid-request",
        detail: `unknown parameter ${key}`,
        errors: [{ field: key, code: "unknown-field" }]
      };
    }
    const values = query.getAll(key);
    if (values.length !== 1) {
      return {
        ok: false,
        problem: "invalid-request",
        detail: `${key} given more than once`,
        errors: [{ field: key, code: "invalid" }]
      };
    }
    out[key] = values[0];
  }
  return { ok: true, value: out };
}

function pageParts(
  raw: Record<string, string>
): QueryResult<{ limit: number; after?: Cursor }> {
  let limit = DEFAULT_PAGE;
  if (raw.limit !== undefined) {
    const parsed = Limit.safeParse(raw.limit);
    if (!parsed.success) {
      return {
        ok: false,
        problem: "invalid-request",
        detail: `limit must be 1 to ${MAX_PAGE}`,
        errors: [{ field: "limit", code: "invalid" }]
      };
    }
    limit = parsed.data;
  }
  if (raw.cursor === undefined) return { ok: true, value: { limit } };
  const cursor = decodeCursor(raw.cursor);
  if (!cursor.ok)
    return {
      ok: false,
      problem: "invalid-cursor",
      detail: "the cursor is not valid"
    };
  return { ok: true, value: { limit, after: cursor.cursor } };
}

/** GET /hostnames?state&limit&cursor */
export function parseListQuery(
  query: URLSearchParams
): QueryResult<{ state?: State; limit: number; after?: Cursor }> {
  const raw = single(query, ["state", "limit", "cursor"]);
  if (!raw.ok) return raw;
  const page = pageParts(raw.value);
  if (!page.ok) return page;
  if (raw.value.state === undefined) return page;
  const state = StateSchema.safeParse(raw.value.state);
  if (!state.success) {
    return {
      ok: false,
      problem: "invalid-request",
      detail: "unknown state",
      errors: [{ field: "state", code: "invalid" }]
    };
  }
  return { ok: true, value: { state: state.data, ...page.value } };
}

/** Checks and events: limit and cursor only. */
export function parsePageQuery(
  query: URLSearchParams
): QueryResult<{ limit: number; after?: Cursor }> {
  const raw = single(query, ["limit", "cursor"]);
  if (!raw.ok) return raw;
  return pageParts(raw.value);
}
