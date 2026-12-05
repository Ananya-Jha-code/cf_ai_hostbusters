// Zod enums for values read back from SQLite (DESIGN §13). Stored strings
// are untrusted until parsed: a bad value must throw, never become a class.
import { describe, expect, it } from "vitest";
import {
  CustomerStatusSchema,
  RoutesToUsSchema,
  StateSchema
} from "../src/core/schemas";

const NOT_STRINGS = [null, undefined, 0, 1, true, {}, []];

describe("CustomerStatusSchema", () => {
  it.each(["active", "churned", "unknown"])("accepts %s", (v) => {
    expect(CustomerStatusSchema.parse(v)).toBe(v);
  });

  it.each(["", "Active", "ACTIVE", " active", "active ", "left", "inactive"])(
    "refuses %j",
    (v) => {
      expect(CustomerStatusSchema.safeParse(v).success).toBe(false);
    }
  );

  it.each(NOT_STRINGS)("refuses non-string %j", (v) => {
    expect(CustomerStatusSchema.safeParse(v).success).toBe(false);
  });
});

describe("RoutesToUsSchema", () => {
  it.each(["yes", "no", "cannot_tell"])("accepts %s", (v) => {
    expect(RoutesToUsSchema.parse(v)).toBe(v);
  });

  it.each(["", "Yes", "true", "cannot-tell", "unknown", "maybe"])(
    "refuses %j",
    (v) => {
      expect(RoutesToUsSchema.safeParse(v).success).toBe(false);
    }
  );

  it.each(NOT_STRINGS)("refuses non-string %j", (v) => {
    expect(RoutesToUsSchema.safeParse(v).success).toBe(false);
  });
});

describe("StateSchema", () => {
  // DESIGN §7: every state, no more.
  const STATES = [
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
  ];

  it("has exactly the §7 states", () => {
    expect([...StateSchema.options].sort()).toEqual([...STATES].sort());
  });

  it.each(STATES)("accepts %s", (v) => {
    expect(StateSchema.parse(v)).toBe(v);
  });

  it.each(["", "Healthy", "deleted", "pending", "moved", "active"])(
    "refuses %j",
    (v) => {
      expect(StateSchema.safeParse(v).success).toBe(false);
    }
  );

  it.each(NOT_STRINGS)("refuses non-string %j", (v) => {
    expect(StateSchema.safeParse(v).success).toBe(false);
  });
});
