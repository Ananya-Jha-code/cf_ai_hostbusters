// The settings form and paste-to-import box (DESIGN §4 step 1, §11). The
// server validates everything again; this gives quick local messages and
// builds request bodies. Pure.
import {
  GRACE_DAYS_ABANDONED,
  GRACE_DAYS_CAPTIVE,
  MAX_IMPORT_ROWS
} from "../config/limits";
import type { ImportRow, Problem, SettingsInput, SettingsView } from "./api";

// ------------------------------------------------------------------ import

const STATUSES = ["active", "churned", "unknown"] as const;

export function parseImportText(text: string): {
  rows: ImportRow[];
  errors: { line: number; message: string }[];
} {
  const rows: ImportRow[] = [];
  const errors: { line: number; message: string }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const fields = line.split(/[,\t]/).map((f) => f.trim());
    if (i === 0 && fields[0].toLowerCase() === "hostname") return;
    if (fields.length > 3) {
      errors.push({
        line: i + 1,
        message: "expected: hostname, customer status, reference"
      });
      return;
    }
    const [hostname, status, ref] = fields;
    const row: ImportRow = { hostname };
    if (status !== undefined && status !== "") {
      const s = status.toLowerCase();
      if (!(STATUSES as readonly string[]).includes(s)) {
        errors.push({
          line: i + 1,
          message: "customer status must be active, churned or unknown"
        });
        return;
      }
      row.customer_status = s as ImportRow["customer_status"];
    }
    if (ref !== undefined && ref !== "") row.customer_ref = ref;
    rows.push(row);
  });
  if (rows.length > MAX_IMPORT_ROWS) {
    return {
      rows: [],
      errors: [
        { line: 0, message: `at most ${MAX_IMPORT_ROWS} hostnames at a time` }
      ]
    };
  }
  return { rows, errors };
}

// ---------------------------------------------------------------- settings

export interface SettingsForm {
  saasTarget: string;
  apexIps: string;
  graceDaysAbandoned: string;
  graceDaysCaptive: string;
  demoMode: boolean;
}

export const DEFAULT_FORM: SettingsForm = {
  saasTarget: "",
  apexIps: "",
  graceDaysAbandoned: String(GRACE_DAYS_ABANDONED.default),
  graceDaysCaptive: String(GRACE_DAYS_CAPTIVE.default),
  demoMode: false
};

export function settingsToForm(s: SettingsView | null): SettingsForm {
  if (s === null) return DEFAULT_FORM;
  return {
    saasTarget: s.saas_target,
    apexIps: s.apex_ips.join(", "),
    graceDaysAbandoned: String(s.grace_days_abandoned),
    graceDaysCaptive: String(s.grace_days_captive),
    demoMode: s.demo_mode
  };
}

function wholeIn(text: string, range: { min: number; max: number }) {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= range.min && n <= range.max ? n : null;
}

export function formToSettings(
  form: SettingsForm
):
  | { ok: true; settings: SettingsInput }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const target = form.saasTarget.trim();
  if (target === "")
    errors.saas_target = "Enter the CNAME target your customers point at.";
  const abandoned = wholeIn(form.graceDaysAbandoned, GRACE_DAYS_ABANDONED);
  if (abandoned === null)
    errors.grace_days_abandoned = `A whole number from ${GRACE_DAYS_ABANDONED.min} to ${GRACE_DAYS_ABANDONED.max}.`;
  const captive = wholeIn(form.graceDaysCaptive, GRACE_DAYS_CAPTIVE);
  if (captive === null)
    errors.grace_days_captive = `A whole number from ${GRACE_DAYS_CAPTIVE.min} to ${GRACE_DAYS_CAPTIVE.max}.`;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      saas_target: target,
      apex_ips: form.apexIps.split(/[\s,]+/).filter((s) => s !== ""),
      grace_days_abandoned: abandoned!,
      grace_days_captive: captive!,
      demo_mode: form.demoMode,
      inventory_source: "manual"
    }
  };
}

/** The server's per-field errors (400 invalid-request), keyed by form field. */
export function fieldErrors(problem: Problem): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(problem.errors)) return out;
  for (const e of problem.errors as {
    field?: unknown;
    code?: unknown;
    detail?: unknown;
  }[]) {
    if (typeof e.field !== "string") continue;
    const text =
      typeof e.detail === "string"
        ? `${String(e.code)}: ${e.detail}`
        : String(e.code);
    const apex = /^apex_ips\[(\d+)\]$/.exec(e.field);
    const key = apex ? "apex_ips" : e.field;
    const msg = apex ? `entry ${Number(apex[1]) + 1}: ${text}` : text;
    out[key] = out[key] ? `${out[key]}; ${msg}` : msg;
  }
  return out;
}
