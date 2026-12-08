// REST representations (DESIGN §11): snake_case JSON built from parsed
// rows. Pure. Stored evidence and findings are JSON the agent wrote; DNS
// values in them were sanitized before they were stored (§12).

import {
  diffChecks,
  type CheckDiff,
  type CheckForDiff
} from "../core/check-diff";
import type { SweepView } from "./sweeps";
import { hostnameEtag } from "../http/etag";
import type {
  CheckRow,
  HostnameRow,
  StoredEvent,
  StoredSettings
} from "./rows";

export function hostnameView(row: HostnameRow, latestCheckId: number | null) {
  return {
    id: row.id,
    hostname: row.hostname,
    state: row.state,
    customer_status: row.customerStatus,
    customer_ref: row.customerRef,
    routes_to_us: row.routesToUs,
    not_routing_since: row.notRoutingSince,
    consecutive_dns_errors: row.consecutiveDnsErrors,
    last_checked_at: row.lastCheckedAt,
    check_requested_at: row.checkRequestedAt,
    generation: row.generation,
    version: row.version,
    latest_check_id: latestCheckId,
    etag: hostnameEtag(row.id, row.version, latestCheckId),
    release_after: row.releaseAfter,
    approved_from: row.approvedFrom,
    kept_until: row.keptUntil,
    release_failures: row.releaseFailures,
    created_at: row.createdAt,
    updated_at: row.updatedAt
  };
}

export function checkView(row: CheckRow, older: CheckRow | null) {
  return {
    id: row.id,
    generation: row.generation,
    sweep_id: row.sweepId,
    started_at: row.startedAt,
    finished_at: row.finishedAt,
    outcome: row.outcome,
    class: row.class,
    routes_to_us: row.routesToUs,
    rule: row.rule,
    evidence: JSON.parse(row.evidenceJson) as unknown,
    findings: JSON.parse(row.findingsJson) as unknown,
    changes: diffChecks(
      forDiff(row),
      older === null ? null : forDiff(older)
    ) as CheckDiff | null
  };
}

function forDiff(row: CheckRow): CheckForDiff {
  const findings = JSON.parse(row.findingsJson) as { code: string }[];
  const evidence = JSON.parse(row.evidenceJson) as {
    dns?: { kind: string; addresses?: string[] };
    ns?: { nameservers?: string[] };
  };
  const isEvidence = row.outcome === "evidence";
  return {
    outcome: row.outcome,
    class: row.class,
    routesToUs: row.routesToUs,
    rule: row.rule,
    findingCodes: findings.map((f) => f.code),
    addresses: isEvidence ? (evidence.dns?.addresses ?? []) : null,
    nameservers: isEvidence ? (evidence.ns?.nameservers ?? []) : null
  };
}

export function eventView(e: StoredEvent) {
  return {
    id: e.id,
    generation: e.generation,
    from_state: e.fromState,
    to_state: e.toState,
    actor: e.actor,
    reason: e.reason,
    check_id: e.checkId,
    kept_until: e.keptUntil,
    at: e.at
  };
}

export function settingsView(s: StoredSettings) {
  return {
    saas_target: s.saasTarget,
    apex_ips: s.apexIps,
    grace_days_abandoned: s.graceDaysAbandoned,
    grace_days_captive: s.graceDaysCaptive,
    demo_mode: s.demoMode,
    inventory_source: s.inventorySource,
    /** §8: releases in manual mode change only HostBusters' own records. */
    simulated: s.inventorySource === "manual",
    version: s.version,
    updated_at: s.updatedAt
  };
}

export function sweepView(s: SweepView) {
  return {
    id: s.id,
    started_at: s.startedAt,
    finished_at: s.finishedAt,
    requested_by: s.requestedBy,
    total: s.total,
    checked: s.checked,
    in_flight: s.inFlight,
    pending: s.pending,
    by_class: s.byClass,
    halted_reason: s.haltedReason,
    flipped: s.flipped,
    acknowledged_at: s.acknowledgedAt
  };
}
