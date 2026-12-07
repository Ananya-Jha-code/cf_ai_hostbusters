// The sample's expected classes against the real rules, in workerd. The
// evidence copies the live DoH answers seen on 2026-12-05 (no network
// here); the live run is recorded in DESIGN §19.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { recordCheck } from "../../src/agent/checks";
import { storageDb } from "../../src/agent/db";
import { importHostnames } from "../../src/agent/import";
import { getLiveHostname, listChecks, putSettings } from "../../src/agent/repo";
import { validateSettings } from "../../src/core/settings";
import type { DnsEvidence } from "../../src/core/routes";
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../../src/seed/sample";
import type { SweepAgent } from "../../src/server";

const LIVE: Record<string, DnsEvidence> = {
  "www.microsoft.com": {
    kind: "resolved",
    cnameChain: [
      "www.microsoft.com-c-3.edgekey.net",
      "e13678.dscb.akamaiedge.net"
    ],
    addresses: ["23.37.18.39", "2600:1406:3a00:981::356e"]
  },
  "github.com": {
    kind: "resolved",
    cnameChain: [],
    addresses: ["20.172.24.160"]
  },
  "cloudflare.com": {
    kind: "resolved",
    cnameChain: [],
    addresses: ["104.16.133.229", "104.16.132.229", "2606:4700::6810:85e5"]
  },
  "hostbusters-gone-7q2x9.com": { kind: "nxdomain" },
  "hostbusters-watch-3k8p1.com": { kind: "nxdomain" },
  "dns.google": {
    kind: "resolved",
    cnameChain: [],
    addresses: ["8.8.4.4", "8.8.8.8", "2001:4860:4860::8888"]
  }
};

describe("the sample, against the rules", () => {
  it("every row gets its expected class, routing and decisive finding", async () => {
    const stub = await getAgentByName(env.SweepAgent, "sample-classes");
    const results = await runInDurableObject(stub, (_a: SweepAgent, state) => {
      const db = storageDb(state.storage);
      const now = Date.now();
      const settings = validateSettings(SAMPLE_SETTINGS);
      if (!settings.ok) throw new Error("sample settings invalid");
      putSettings(db, settings.settings, null, now);
      const imported = importHostnames(
        db,
        SAMPLE_ROWS.map(({ hostname, customer_status }) => ({
          hostname,
          customer_status
        })),
        "user",
        now
      );
      if (!imported.ok) throw new Error("import failed");
      return SAMPLE_ROWS.map(({ hostname }) => {
        const row = getLiveHostname(db, hostname)!;
        recordCheck(
          db,
          {
            hostnameId: row.id,
            generation: row.generation,
            sweepId: null,
            startedAt: now,
            finishedAt: now,
            collected: {
              kind: "evidence",
              dns: LIVE[hostname],
              ns: { domain: hostname, nameservers: [] },
              lookups: []
            }
          },
          now
        );
        const after = getLiveHostname(db, hostname)!;
        const check = listChecks(db, row.id)[0];
        const findings = JSON.parse(check.findingsJson) as {
          code: string;
          decisive: boolean;
        }[];
        return {
          hostname,
          class: after.state,
          routesToUs: after.routesToUs,
          decisive: findings.find((f) => f.decisive)?.code
        };
      });
    });
    expect(results).toEqual(
      SAMPLE_ROWS.map((r) => ({
        hostname: r.hostname,
        class: r.expect.class,
        routesToUs: r.expect.routesToUs,
        decisive: r.expect.decisive
      }))
    );
  });
});
