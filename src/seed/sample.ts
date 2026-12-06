// "Load sample data" (Milestone 3): real hostnames whose live DNS gives a
// reviewer every class quickly, in manual mode (nothing outside HostBusters
// is changed). Unlike src/seed/demo.ts, these resolve on the real internet,
// so their classes depend on live DNS; they were chosen for answers that
// do not change with the resolver's location (checked 2026-12-05, result
// in DESIGN §19).
//
// - www.microsoft.com's CNAME chain reaches the target below.
// - github.com's address changes between lookups but is always outside
//   Cloudflare's ranges and outside the apex range.
// - cloudflare.com resolves only to Cloudflare addresses: cannot_tell.
// - The two hostbusters-*.com names do not exist (NXDOMAIN).
// - dns.google is anycast 8.8.8.8 / 8.8.4.4 everywhere, inside the apex
//   range, so it routes to "us": churned plus routing is captive.
//   (wikipedia.org was rejected: its address depends on location.)
//
// suspect is not here: it needs 7 days of not routing; watching turns
// into suspect after 7 days.
import type { HostnameClass, RoutesToUs } from "../core/classify";
import type { FindingCode } from "../core/findings";

/**
 * Shown wherever sample rows appear, so a drifted or captive row does not
 * read as a claim about the company behind the public site.
 */
export const SAMPLE_NOTE =
  "Sample data: public sites used as examples, not real customers. Their customer statuses and the CNAME target are made up; each class comes from the site's live DNS checked against those made-up settings, and says nothing about the company.";

/** Every sample row's customer reference starts with this. */
export const SAMPLE_REF_PREFIX = "sample-";

export function isSampleRef(ref: string | null | undefined): boolean {
  return typeof ref === "string" && ref.startsWith(SAMPLE_REF_PREFIX);
}

export const SAMPLE_SETTINGS = {
  saas_target: "www.microsoft.com-c-3.edgekey.net",
  apex_ips: ["8.8.8.0/24"],
  grace_days_abandoned: 7,
  grace_days_captive: 1,
  demo_mode: true,
  inventory_source: "manual" as const
};

export const SAMPLE_ROWS: {
  hostname: string;
  customer_status: "active" | "churned" | "unknown";
  customer_ref: string;
  expect: {
    class: HostnameClass;
    routesToUs: RoutesToUs;
    decisive: FindingCode;
  };
}[] = [
  {
    hostname: "www.microsoft.com",
    customer_status: "active",
    customer_ref: "sample-healthy",
    expect: { class: "healthy", routesToUs: "yes", decisive: "CNAME_TO_TARGET" }
  },
  {
    hostname: "github.com",
    customer_status: "active",
    customer_ref: "sample-drifted",
    expect: {
      class: "drifted",
      routesToUs: "no",
      decisive: "ADDRESS_ELSEWHERE"
    }
  },
  {
    hostname: "cloudflare.com",
    customer_status: "unknown",
    customer_ref: "sample-cannot-tell",
    expect: {
      class: "healthy",
      routesToUs: "cannot_tell",
      decisive: "NO_CNAME_CLOUDFLARE_IPS"
    }
  },
  {
    hostname: "hostbusters-gone-7q2x9.com",
    customer_status: "churned",
    customer_ref: "sample-abandoned",
    expect: { class: "abandoned", routesToUs: "no", decisive: "NXDOMAIN" }
  },
  {
    hostname: "hostbusters-watch-3k8p1.com",
    customer_status: "unknown",
    customer_ref: "sample-watching",
    expect: { class: "watching", routesToUs: "no", decisive: "NXDOMAIN" }
  },
  {
    hostname: "dns.google",
    customer_status: "churned",
    customer_ref: "sample-captive",
    expect: { class: "captive", routesToUs: "yes", decisive: "APEX_IPS_MATCH" }
  }
];
