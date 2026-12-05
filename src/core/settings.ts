// PUT /settings body validation (DESIGN §11; apex_ips rules in §12, grace
// periods in §14). Pure: unknown JSON in, normalized settings or a list of
// field errors out. Every field is checked, so one response lists every
// problem.

import { z } from "zod";
import {
  APEX_MIN_PREFIX_V4,
  APEX_MIN_PREFIX_V6,
  GRACE_DAYS_ABANDONED,
  GRACE_DAYS_CAPTIVE,
  MAX_APEX_IPS
} from "../config/limits";
import { normalizeHostname } from "./hostname";
import { isReservedRange, parseCidr, type Cidr } from "./ip";

export type InventorySource = "manual" | "cloudflare";

export interface Settings {
  saasTarget: string;
  /** Addresses or CIDR ranges, trimmed, as entered. */
  apexIps: string[];
  graceDaysAbandoned: number;
  graceDaysCaptive: number;
  demoMode: boolean;
  inventorySource: InventorySource;
}

export type SettingsErrorCode =
  | "invalid"
  | "unknown-field"
  | "invalid-hostname"
  | "invalid-cidr"
  | "prefix-too-wide"
  | "reserved-range"
  | "duplicate"
  | "too-many"
  | "unsupported";

export interface SettingsError {
  /** Body field name; `apex_ips[i]` for one entry. */
  field: string;
  code: SettingsErrorCode;
  detail?: string;
}

export type SettingsResult =
  | { ok: true; settings: Settings }
  | { ok: false; errors: SettingsError[] };

// Raw input caps, before any parsing; the real limits come after.
const MAX_TARGET_CHARS = 1024;
const MAX_APEX_ENTRY_CHARS = 64;

const FIELDS = {
  saas_target: z.string().max(MAX_TARGET_CHARS),
  apex_ips: z.array(z.unknown()),
  grace_days_abandoned: z
    .number()
    .int()
    .min(GRACE_DAYS_ABANDONED.min)
    .max(GRACE_DAYS_ABANDONED.max),
  grace_days_captive: z
    .number()
    .int()
    .min(GRACE_DAYS_CAPTIVE.min)
    .max(GRACE_DAYS_CAPTIVE.max),
  // A real JSON boolean: the string "false" is refused, never coerced.
  demo_mode: z.boolean(),
  inventory_source: z.enum(["manual", "cloudflare"])
} as const;

type Field = keyof typeof FIELDS;

export function validateSettings(body: unknown): SettingsResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      errors: [{ field: "", code: "invalid", detail: "body must be an object" }]
    };
  }
  const input = body as Record<string, unknown>;
  const errors: SettingsError[] = [];

  for (const key of Object.keys(input)) {
    if (!(key in FIELDS)) errors.push({ field: key, code: "unknown-field" });
  }

  // Shape first, field by field, so one bad field does not hide the others.
  const values: Partial<Record<Field, unknown>> = {};
  for (const field of Object.keys(FIELDS) as Field[]) {
    const parsed = FIELDS[field].safeParse(input[field]);
    if (parsed.success) values[field] = parsed.data;
    else
      errors.push({
        field,
        code: "invalid",
        detail: parsed.error.issues[0]?.message
      });
  }

  let saasTarget: string | undefined;
  if (typeof values.saas_target === "string") {
    const normalized = normalizeHostname(values.saas_target);
    if (normalized.ok) saasTarget = normalized.hostname;
    else
      errors.push({
        field: "saas_target",
        code: "invalid-hostname",
        detail: normalized.reason
      });
  }

  let apexIps: string[] | undefined;
  if (Array.isArray(values.apex_ips)) {
    const checked = checkApexIps(values.apex_ips);
    if (Array.isArray(checked)) apexIps = checked;
    else errors.push(...checked.errors);
  }

  if (values.inventory_source === "cloudflare") {
    // The cloudflare adapter arrives in Milestone 5 (§8, §19).
    errors.push({
      field: "inventory_source",
      code: "unsupported",
      detail: "cloudflare"
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      saasTarget: saasTarget as string,
      apexIps: apexIps as string[],
      graceDaysAbandoned: values.grace_days_abandoned as number,
      graceDaysCaptive: values.grace_days_captive as number,
      demoMode: values.demo_mode as boolean,
      inventorySource: values.inventory_source as InventorySource
    }
  };
}

/**
 * §12: each entry parses, is no wider than /24 (IPv4) or /48 (IPv6), and
 * touches no private or reserved range. A wide range would make routing
 * rule 4 answer "yes" for hostnames that are not ours: a live customer
 * whose DNS broke would show healthy instead of drifted, and an abandoned
 * hostname would show captive.
 */
function checkApexIps(
  entries: unknown[]
): string[] | { errors: SettingsError[] } {
  if (entries.length > MAX_APEX_IPS) {
    return {
      errors: [
        {
          field: "apex_ips",
          code: "too-many",
          detail: `at most ${MAX_APEX_IPS}`
        }
      ]
    };
  }

  const errors: SettingsError[] = [];
  const out: string[] = [];
  const seen = new Map<string, number>();

  entries.forEach((entry, i) => {
    const field = `apex_ips[${i}]`;
    if (typeof entry !== "string") {
      errors.push({ field, code: "invalid", detail: "must be a string" });
      return;
    }
    const text = entry.trim();
    let range: Cidr;
    try {
      if (text.length > MAX_APEX_ENTRY_CHARS) throw new Error("too long");
      range = parseCidr(text);
    } catch {
      errors.push({ field, code: "invalid-cidr" });
      return;
    }

    const minPrefix =
      range.version === 4 ? APEX_MIN_PREFIX_V4 : APEX_MIN_PREFIX_V6;
    if (range.prefix < minPrefix) {
      errors.push({
        field,
        code: "prefix-too-wide",
        detail: `at most /${minPrefix}`
      });
      return;
    }
    if (isReservedRange(range)) {
      errors.push({ field, code: "reserved-range" });
      return;
    }

    const key = `${range.version}/${range.base}/${range.prefix}`;
    const first = seen.get(key);
    if (first !== undefined) {
      errors.push({
        field,
        code: "duplicate",
        detail: `same as apex_ips[${first}]`
      });
      return;
    }
    seen.set(key, i);
    out.push(text);
  });

  return errors.length > 0 ? { errors } : out;
}
