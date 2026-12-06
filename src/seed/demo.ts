// Demo seed data (DESIGN §4, §19 Milestone 2): 14 hostnames that cover
// every class, for tests and the demo. The domains are made up. Their DNS
// answers are synthetic fixtures (tests/fixtures/doh/seed.json); against
// live DNS these names do not resolve the way the comments say.
//
// The suspect row needs a not_routing_since in the past, which no import
// can set; seedDemo sets it directly. It is a field, not a state, and
// only the seed does this.

import type { CustomerStatus } from "../core/classify";
import type { Settings } from "../core/settings";
import type { Db } from "../agent/db";
import { importHostnames } from "../agent/import";
import { getLiveHostname, seedNotRoutingSince } from "../agent/repo";

export const DEMO_SAAS_TARGET = "customers.hostbusters-saas.com";
/** An apex-proxying address; in Cloudflare's ranges, as such addresses usually are. */
export const DEMO_APEX_IP = "162.159.140.10";

export const DEMO_SETTINGS: Settings = {
  saasTarget: DEMO_SAAS_TARGET,
  apexIps: [DEMO_APEX_IP],
  graceDaysAbandoned: 7,
  graceDaysCaptive: 1,
  demoMode: true,
  inventorySource: "manual"
};

export interface DemoHostname {
  hostname: string;
  customerStatus: CustomerStatus;
  /** For the suspect case: routing stopped this many days ago. */
  notRoutingDaysAgo?: number;
  /** What its DNS looks like in the fixtures, and the class that gives. */
  scenario: string;
}

export const DEMO_HOSTNAMES: readonly DemoHostname[] = [
  {
    hostname: "shop.alder-demo.com",
    customerStatus: "active",
    scenario: "CNAME to the target: healthy"
  },
  {
    hostname: "birch-demo.com",
    customerStatus: "active",
    scenario: "apex IP: healthy"
  },
  {
    hostname: "www.cedar-demo.com",
    customerStatus: "active",
    scenario: "Cloudflare address, no CNAME: healthy (cannot tell)"
  },
  {
    hostname: "shop.dogwood-demo.com",
    customerStatus: "active",
    scenario: "CNAME elsewhere: drifted"
  },
  {
    hostname: "www.elm-demo.com",
    customerStatus: "active",
    scenario: "NXDOMAIN: drifted"
  },
  {
    hostname: "shop.fir-demo.com",
    customerStatus: "churned",
    scenario: "CNAME to the target: captive"
  },
  {
    hostname: "ginkgo-demo.com",
    customerStatus: "churned",
    scenario: "apex IP: captive"
  },
  {
    hostname: "www.hazel-demo.com",
    customerStatus: "churned",
    scenario: "address elsewhere: abandoned"
  },
  {
    hostname: "www.juniper-demo.com",
    customerStatus: "churned",
    scenario: "Cloudflare address: abandoned (cannot tell)"
  },
  {
    hostname: "shop.larch-demo.com",
    customerStatus: "churned",
    scenario: "CNAME to a name that does not exist: abandoned"
  },
  {
    hostname: "old.maple-demo.com",
    customerStatus: "unknown",
    notRoutingDaysAgo: 10,
    scenario: "NXDOMAIN for 10 days, no owner: suspect"
  },
  {
    hostname: "new.oak-demo.com",
    customerStatus: "unknown",
    scenario: "exists with no records, just started: watching"
  },
  {
    hostname: "www.pine-demo.com",
    customerStatus: "unknown",
    scenario: "CNAME to the target: healthy"
  },
  {
    hostname: "www.spruce-demo.com",
    customerStatus: "active",
    scenario: "SERVFAIL: a DNS error, no class"
  }
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Imports the demo hostnames (customer_ref "demo-N") and backdates the suspect row. */
export function seedDemo(db: Db, now: number): Map<string, number> {
  const r = importHostnames(
    db,
    DEMO_HOSTNAMES.map((h, i) => ({
      hostname: h.hostname,
      customer_status: h.customerStatus,
      customer_ref: `demo-${i + 1}`
    })),
    "user",
    now
  );
  if (!r.ok || r.results.some((x) => !x.ok))
    throw new Error("demo seed import failed");

  const ids = new Map<string, number>();
  for (const h of DEMO_HOSTNAMES) {
    const row = getLiveHostname(db, h.hostname)!;
    ids.set(h.hostname, row.id);
    if (h.notRoutingDaysAgo !== undefined)
      seedNotRoutingSince(db, row.id, now - h.notRoutingDaysAgo * DAY_MS);
  }
  return ids;
}
