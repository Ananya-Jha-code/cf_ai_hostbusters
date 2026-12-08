// Stored rows, parsed at the edge (DESIGN §13). Every value read back from
// SQLite goes through these schemas, so a bad stored value throws here
// rather than reaching classify() or transition(). Pure: no Cloudflare
// APIs, so the parsing is unit tested in Node.

import { z } from "zod";
import {
  ActorSchema,
  CustomerStatusSchema,
  HostnameClassSchema,
  RouteRuleSchema,
  RoutesToUsSchema,
  StateSchema
} from "../core/schemas";

const id = z.number().int().nonnegative();
const time = z.number().int().nonnegative();
const nullableTime = time.nullable();

export const HOSTNAME_COLUMNS = `id, hostname, generation, state, version,
  customer_ref, customer_status, routes_to_us, not_routing_since,
  release_after, approved_from, kept_until, inventory_ref,
  inventory_removed_at, consecutive_dns_errors, last_checked_at, check_requested_at, created_at,
  updated_at, release_failures`;

const HostnameRowSchema = z
  .object({
    id,
    hostname: z.string(),
    generation: id,
    state: StateSchema,
    version: z.number().int().positive(),
    customer_ref: z.string().nullable(),
    customer_status: CustomerStatusSchema,
    routes_to_us: RoutesToUsSchema.nullable(),
    not_routing_since: nullableTime,
    release_after: nullableTime,
    approved_from: StateSchema.nullable(),
    kept_until: nullableTime,
    inventory_ref: z.string().nullable(),
    inventory_removed_at: nullableTime,
    consecutive_dns_errors: id,
    last_checked_at: nullableTime,
    check_requested_at: nullableTime,
    created_at: time,
    updated_at: time,
    release_failures: id
  })
  .transform((r) => ({
    id: r.id,
    hostname: r.hostname,
    generation: r.generation,
    state: r.state,
    version: r.version,
    customerRef: r.customer_ref,
    customerStatus: r.customer_status,
    routesToUs: r.routes_to_us,
    notRoutingSince: r.not_routing_since,
    releaseAfter: r.release_after,
    approvedFrom: r.approved_from,
    keptUntil: r.kept_until,
    inventoryRef: r.inventory_ref,
    inventoryRemovedAt: r.inventory_removed_at,
    consecutiveDnsErrors: r.consecutive_dns_errors,
    lastCheckedAt: r.last_checked_at,
    checkRequestedAt: r.check_requested_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    releaseFailures: r.release_failures
  }));

export type HostnameRow = z.output<typeof HostnameRowSchema>;

export function parseHostnameRow(raw: unknown): HostnameRow {
  return HostnameRowSchema.parse(raw);
}

export const CHECK_COLUMNS = `id, hostname_id, generation, sweep_id,
  started_at, finished_at, outcome, class, routes_to_us, rule,
  evidence_json, findings_json`;

const CheckRowSchema = z
  .object({
    id,
    hostname_id: id,
    generation: id,
    sweep_id: id.nullable(),
    started_at: time,
    finished_at: time,
    outcome: z.enum(["evidence", "dns_error"]),
    class: HostnameClassSchema.nullable(),
    routes_to_us: RoutesToUsSchema.nullable(),
    rule: RouteRuleSchema.nullable(),
    evidence_json: z.string(),
    findings_json: z.string()
  })
  .transform((r) => ({
    id: r.id,
    hostnameId: r.hostname_id,
    generation: r.generation,
    sweepId: r.sweep_id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    outcome: r.outcome,
    class: r.class,
    routesToUs: r.routes_to_us,
    rule: r.rule,
    evidenceJson: r.evidence_json,
    findingsJson: r.findings_json
  }));

export type CheckRow = z.output<typeof CheckRowSchema>;

export function parseCheckRow(raw: unknown): CheckRow {
  return CheckRowSchema.parse(raw);
}

export const EVENT_COLUMNS = `id, hostname_id, generation, from_state,
  to_state, actor, reason, check_id, kept_until, at`;

const EventRowSchema = z
  .object({
    id,
    hostname_id: id,
    generation: id,
    from_state: StateSchema.nullable(),
    to_state: StateSchema,
    actor: ActorSchema,
    reason: z.string(),
    check_id: id.nullable(),
    kept_until: nullableTime,
    at: time
  })
  .transform((r) => ({
    id: r.id,
    hostnameId: r.hostname_id,
    generation: r.generation,
    fromState: r.from_state,
    toState: r.to_state,
    actor: r.actor,
    reason: r.reason,
    checkId: r.check_id,
    keptUntil: r.kept_until,
    at: r.at
  }));

export type StoredEvent = z.output<typeof EventRowSchema>;

export function parseEventRow(raw: unknown): StoredEvent {
  return EventRowSchema.parse(raw);
}

export const SETTINGS_COLUMNS = `id, saas_target, apex_ips_json,
  grace_days_abandoned, grace_days_captive, demo_mode, inventory_source,
  version, updated_at`;

const ApexIpsJson = z.string().transform((text, ctx) => {
  try {
    return z.array(z.string()).parse(JSON.parse(text));
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "apex_ips_json is not a list of strings"
    });
    return z.NEVER;
  }
});

const SettingsRowSchema = z
  .object({
    id: z.literal(1),
    saas_target: z.string(),
    apex_ips_json: ApexIpsJson,
    grace_days_abandoned: z.number().int().positive(),
    grace_days_captive: z.number().int().positive(),
    demo_mode: z.union([z.literal(0), z.literal(1)]),
    inventory_source: z.enum(["manual", "cloudflare"]),
    version: z.number().int().positive(),
    updated_at: time
  })
  .transform((r) => ({
    saasTarget: r.saas_target,
    apexIps: r.apex_ips_json,
    graceDaysAbandoned: r.grace_days_abandoned,
    graceDaysCaptive: r.grace_days_captive,
    demoMode: r.demo_mode === 1,
    inventorySource: r.inventory_source,
    version: r.version,
    updatedAt: r.updated_at
  }));

export type StoredSettings = z.output<typeof SettingsRowSchema>;

export function parseSettingsRow(raw: unknown): StoredSettings {
  return SettingsRowSchema.parse(raw);
}
