// The answer guards (spike B rerun). An assistant answer that is only a
// tool call written out as JSON, or a turn that ended with no answer text,
// is shown with a fixed message. Pure.
import { describe, expect, it } from "vitest";
import {
  TOOL_CALL_ANSWER_MESSAGE,
  UNFINISHED_ANSWER_MESSAGE,
  isToolCallAnswer,
  isUnfinishedAnswer
} from "../src/ui/answer-guard";

describe("isToolCallAnswer", () => {
  it.each([
    // Seen in the spike B rerun (system.v1, "List 3 hostnames.").
    [
      'The function call is {"name": "list_hostnames", "parameters": {"limit": 3}}.'
    ],
    [
      'The function call is: {"name": "list_hostnames", "parameters": {"limit": 3}}'
    ],
    ['{"name": "list_hostnames", "parameters": {"limit": 3}}'],
    ['  {"name":"get_hostname","parameters":{"hostname":"dns.google"}}  '],
    ['{"name": "sweep_summary", "parameters": {}}'],
    ['{"type": "function", "name": "sweep_summary", "parameters": {}}'],
    ['{"name": "get_hostname", "arguments": {"hostname": "a.example.com"}}'],
    ['```json\n{"name": "list_hostnames", "parameters": {}}\n```'],
    ['Tool call: {"name": "list_hostnames", "parameters": {}}'],
    ['<|python_tag|>{"name": "list_hostnames", "parameters": {}}'],
    // Seen in the follow-up (system.v1 with more_available): any one
    // lead-in sentence under 120 characters.
    [
      'The function call to list 3 hostnames is {"name": "list_hostnames", "parameters": {"limit": 3}}.'
    ],
    [
      'To answer that, I would call: {"name": "sweep_summary", "parameters": {}}'
    ],
    ['Here it is:\n```json\n{"name": "sweep_summary", "parameters": {}}\n```'],
    [`${"x".repeat(119)} {"name": "sweep_summary", "parameters": {}}`],
    ['I checked it. {"name": "sweep_summary", "parameters": {}}']
  ])("%j is a tool call", (text) => {
    expect(isToolCallAnswer(text)).toBe(true);
  });

  it.each([
    ["dns.google is captive because of APEX_IPS_MATCH."],
    // An answer that quotes JSON among other words is an answer.
    [
      'I called {"name": "list_hostnames", "parameters": {}} and found 6 hostnames.'
    ],
    [
      'The function call is {"name": "list_hostnames", "parameters": {"limit": 3}}. This will return 3 hostnames.'
    ],
    ['{"hostname": "dns.google", "state": "captive"}'],
    ['{"name": "dns.google"}'],
    ['{"name": 3, "parameters": {}}'],
    ['{"name": "list_hostnames", "parameters": "limit=3"}'],
    ['{"name": "list_hostnames", "parameters": {}, "note": "x"}'],
    ['[{"name": "list_hostnames", "parameters": {}}]'],
    ['{"name": "list_hostnames", "parameters": {'],
    ["{}"],
    // Two sentences before the call, or a lead-in of 120 characters or more.
    ['Sure. The call is: {"name": "sweep_summary", "parameters": {}}'],
    [`${"x".repeat(120)} {"name": "sweep_summary", "parameters": {}}`],
    [""],
    ["   "]
  ])("%j is not", (text) => {
    expect(isToolCallAnswer(text)).toBe(false);
  });
});

it("the fixed message is short and says to ask again", () => {
  expect(TOOL_CALL_ANSWER_MESSAGE.length).toBeLessThan(120);
  expect(TOOL_CALL_ANSWER_MESSAGE).toMatch(/ask again/i);
});

describe("isUnfinishedAnswer", () => {
  const tool = { type: "tool-list_hostnames", state: "output-available" };
  it.each([
    ["no parts", []],
    ["only tool calls (the step limit)", [{ type: "step-start" }, tool, tool]],
    ["only empty text", [tool, { type: "text", text: "" }]],
    ["only blank text", [{ type: "text", text: " \n " }]]
  ])("%s: unfinished", (_label, parts) => {
    expect(isUnfinishedAnswer(parts)).toBe(true);
  });

  it.each([
    ["an answer", [{ type: "text", text: "dns.google is captive." }]],
    ["tools then an answer", [tool, { type: "text", text: "6 hostnames." }]],
    // The answer guard shows its own message for these.
    [
      "a written-out call",
      [{ type: "text", text: '{"name": "x", "parameters": {}}' }]
    ]
  ])("%s: finished", (_label, parts) => {
    expect(isUnfinishedAnswer(parts)).toBe(false);
  });

  it("the fixed message", () => {
    expect(UNFINISHED_ANSWER_MESSAGE).toBe(
      "This answer didn't finish; please ask again."
    );
  });
});
