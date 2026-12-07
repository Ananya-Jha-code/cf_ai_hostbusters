// The answer guard: an assistant answer that is only a tool call written
// out as JSON is shown as a fixed message instead (spike B rerun). Pure.
import { describe, expect, it } from "vitest";
import {
  TOOL_CALL_ANSWER_MESSAGE,
  isToolCallAnswer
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
    ['<|python_tag|>{"name": "list_hostnames", "parameters": {}}']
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
