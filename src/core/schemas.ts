// Zod enums for values read back from SQLite (DESIGN §13). Stored strings
// are parsed at the edge, so a bad value throws instead of reaching
// classify() or transition(). The type checks below keep each schema equal
// to the type it parses; adding a state in one place and not the other
// fails `tsc`.

import { z } from "zod";
import type { CustomerStatus, RoutesToUs } from "./classify";
import type { State } from "./transition";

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

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

const typesMatch: [
  Equal<z.infer<typeof CustomerStatusSchema>, CustomerStatus>,
  Equal<z.infer<typeof RoutesToUsSchema>, RoutesToUs>,
  Equal<z.infer<typeof StateSchema>, State>
] = [true, true, true];
void typesMatch;
