import { describe, expect, it } from "vitest";
import { isAlreadyExistsError } from "../src/core/errors";

// DESIGN §14. The exact message recorded in spike C (spikes/README.md). If
// the SDK changes its wording, this test fails instead of deduplication
// breaking silently.
const SPIKE_C_MESSAGE =
  'WorkflowError: (instance.already_exists) Workflow instance with id "dup-1" already exists';

describe("isAlreadyExistsError", () => {
  it("matches the exact spike C error (a plain Error)", () => {
    expect(isAlreadyExistsError(new Error(SPIKE_C_MESSAGE))).toBe(true);
  });

  it("matches when the message is wrapped with a prefix", () => {
    expect(
      isAlreadyExistsError(new Error(`runWorkflow failed: ${SPIKE_C_MESSAGE}`))
    ).toBe(true);
  });

  it("matches an Error subclass with the same message", () => {
    expect(isAlreadyExistsError(new TypeError(SPIKE_C_MESSAGE))).toBe(true);
  });

  it("rejects other workflow errors", () => {
    expect(
      isAlreadyExistsError(
        new Error(
          'WorkflowError: (instance.not_found) Workflow instance "x" not found'
        )
      )
    ).toBe(false);
  });

  it("rejects the code without its parentheses", () => {
    expect(
      isAlreadyExistsError(new Error("instance.already_exists, apparently"))
    ).toBe(false);
  });

  it("rejects unrelated errors", () => {
    expect(isAlreadyExistsError(new TypeError("fetch failed"))).toBe(false);
    expect(isAlreadyExistsError(new Error(""))).toBe(false);
  });

  it("rejects non-Error values, even with the same text", () => {
    for (const value of [
      SPIKE_C_MESSAGE,
      { message: SPIKE_C_MESSAGE },
      { name: "Error", message: SPIKE_C_MESSAGE },
      null,
      undefined,
      42,
      ["(instance.already_exists)"]
    ]) {
      expect(isAlreadyExistsError(value), String(value)).toBe(false);
    }
  });
});
