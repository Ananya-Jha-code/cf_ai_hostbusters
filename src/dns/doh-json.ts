// DESIGN §12, "Parsing the JSON". Pure: response text in, a checked and
// cleaned response out. Everything in the body is untrusted, so the shape
// is checked field by field, names are normalized, and every string that
// could be stored or shown is sanitized. The JSON format has no RFC and may
// change (§12), so this is the only module that knows it; swapping to the
// wireformat means replacing this file, not the rules.

import { DOH_MAX_COMMENTS } from "../config/limits";
import { normalizeName } from "../core/hostname";
import { sanitizeDnsText } from "../core/sanitize";

/** Record types by number, as the JSON format sends them (spike A). */
export const RR = { A: 1, NS: 2, CNAME: 5, SOA: 6, AAAA: 28 } as const;

/** DNS response codes used by the client (§12). */
export const RCODE = { NOERROR: 0, SERVFAIL: 2, NXDOMAIN: 3 } as const;

export interface DohRecord {
  /** Owner name, normalized; null when normalizeName refuses it. */
  name: string | null;
  type: number;
  ttl: number;
  /** Record data, sanitized and capped: for storing and showing only. */
  data: string;
  /**
   * CNAME and NS only: `data` normalized as a name. Null for other types
   * and when normalizeName refuses it, so a refused name can never match
   * saas_target (§12). Rules compare this, never `data`.
   */
  target: string | null;
}

export interface DohResponse {
  /** The DNS response code (`Status`). */
  status: number;
  /** `TC`. */
  truncated: boolean;
  /** Empty when the key is missing: a missing key means no records (§12). */
  answer: DohRecord[];
  authority: DohRecord[];
  /** `Comment`, sanitized, at most DOH_MAX_COMMENTS. */
  comments: string[];
}

export interface DohQuestion {
  /** Normalized name, as sent. */
  name: string;
  type: number;
}

export type DohParseResult =
  | { ok: true; response: DohResponse }
  | { ok: false; error: "malformed"; detail: string };

const NAME_TYPES = new Set<number>([RR.CNAME, RR.NS]);

class Malformed extends Error {}

/**
 * Parses one DoH JSON response and checks it answers `question`. A
 * `detail` names the field that failed and never echoes response text.
 */
export function parseDohJson(
  text: string,
  question: DohQuestion
): DohParseResult {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, error: "malformed", detail: "body is not JSON" };
  }
  try {
    return { ok: true, response: parseBody(body, question) };
  } catch (e) {
    if (e instanceof Malformed) {
      return { ok: false, error: "malformed", detail: e.message };
    }
    throw e;
  }
}

function parseBody(body: unknown, question: DohQuestion): DohResponse {
  if (!isObject(body)) throw new Malformed("body is not an object");

  const status = body.Status;
  if (!isUint(status))
    throw new Malformed("Status is not a non-negative integer");

  const tc = body.TC ?? false;
  if (typeof tc !== "boolean") throw new Malformed("TC is not a boolean");

  checkQuestion(body.Question, question);

  return {
    status,
    truncated: tc,
    answer: parseRecords(body.Answer, "Answer"),
    authority: parseRecords(body.Authority, "Authority"),
    comments: parseComments(body.Comment)
  };
}

function checkQuestion(value: unknown, expected: DohQuestion): void {
  if (!Array.isArray(value) || value.length === 0 || !isObject(value[0])) {
    throw new Malformed("Question is missing");
  }
  const q = value[0];
  if (typeof q.name !== "string" || q.type !== expected.type) {
    throw new Malformed("Question does not match the query");
  }
  const name = normalizeName(q.name);
  if (!name.ok || name.hostname !== expected.name) {
    throw new Malformed("Question does not match the query");
  }
}

function parseRecords(value: unknown, section: string): DohRecord[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Malformed(`${section} is not a list`);
  return value.map((record, i) => parseRecord(record, `${section}[${i}]`));
}

function parseRecord(value: unknown, path: string): DohRecord {
  if (!isObject(value)) throw new Malformed(`${path} is not an object`);
  const { name, type, TTL: ttl, data } = value;
  if (typeof name !== "string")
    throw new Malformed(`${path}.name is not a string`);
  if (!isUint(type))
    throw new Malformed(`${path}.type is not a non-negative integer`);
  if (!isUint(ttl))
    throw new Malformed(`${path}.TTL is not a non-negative integer`);
  if (typeof data !== "string")
    throw new Malformed(`${path}.data is not a string`);

  const owner = normalizeName(name);
  let target: string | null = null;
  if (NAME_TYPES.has(type)) {
    const normalized = normalizeName(data);
    target = normalized.ok ? normalized.hostname : null;
  }
  return {
    name: owner.ok ? owner.hostname : null,
    type,
    ttl,
    data: sanitizeDnsText(data),
    target
  };
}

/** Optional extra text: a bad shape drops it rather than failing the answer. */
function parseComments(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is string => typeof c === "string")
    .slice(0, DOH_MAX_COMMENTS)
    .map(sanitizeDnsText);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUint(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
