// Zod enums for values read back from SQLite (DESIGN §13). Stored strings
// are parsed at the edge, so a bad value throws instead of reaching
// classify() or transition(). The type checks below keep each schema equal
// to the type it parses; adding a state in one place and not the other
// fails `tsc`.

import { z } from "zod";
import type { CustomerStatus, HostnameClass, RoutesToUs } from "./classify";
import type { RouteRule } from "./routes";
import type { Actor, State } from "./transition";

export const CustomerStatusSchema = z.enum(["active", "churned", "unknown"]);

export const RoutesToUsSchema = z.enum(["yes", "no", "cannot_tell"]);

export const StateSchema = z.enum([
  "unknown",
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive",
  "approved",
  "releasing",
  "released",
  "kept"
]);

export const HostnameClassSchema = z.enum([
  "healthy",
  "watching",
  "drifted",
  "suspect",
  "abandoned",
  "captive"
]);

export const ActorSchema = z.enum(["user", "model", "system", "schedule"]);

export const RouteRuleSchema = z.enum([
  "probe-ours",
  "probe-not-ours",
  "cf-moved",
  "cname-target",
  "apex-ip",
  "nxdomain",
  "no-records",
  "cname-elsewhere",
  "address-elsewhere",
  "cannot-tell"
]);

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

const typesMatch: [
  Equal<z.infer<typeof CustomerStatusSchema>, CustomerStatus>,
  Equal<z.infer<typeof RoutesToUsSchema>, RoutesToUs>,
  Equal<z.infer<typeof StateSchema>, State>,
  Equal<z.infer<typeof HostnameClassSchema>, HostnameClass>,
  Equal<z.infer<typeof ActorSchema>, Actor>,
  Equal<z.infer<typeof RouteRuleSchema>, RouteRule>
] = [true, true, true, true, true, true];
void typesMatch;
