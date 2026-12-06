// History pruning for the model (DESIGN §15): earlier turns keep only
// their text (spike B: a previous turn's tool calls were replayed on an
// unrelated prompt), and history fits a message and character budget.
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { pruneHistory } from "../src/ai/history";
import {
  CHAT_HISTORY_MAX_CHARS,
  CHAT_HISTORY_MAX_MESSAGES
} from "../src/config/limits";

const user = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }]
});
const assistant = (id: string, text: string): UIMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text }]
});
const toolPart = {
  type: "tool-calculate",
  toolCallId: "c1",
  state: "output-available",
  input: { a: "100", b: "2" },
  output: { result: 200 }
} as unknown as UIMessage["parts"][number];

describe("pruneHistory", () => {
  it("earlier turns lose tool, reasoning, step and file parts and keep text", () => {
    const messages: UIMessage[] = [
      user("u1", "what is 100 times 2"),
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "thinking", state: "done" },
          toolPart,
          { type: "text", text: "It is 200." }
        ]
      },
      user("u2", "introduce yourself")
    ];
    expect(pruneHistory(messages)).toEqual([
      user("u1", "what is 100 times 2"),
      assistant("a1", "It is 200."),
      user("u2", "introduce yourself")
    ]);
  });

  it("an earlier message left with no text is dropped", () => {
    const messages: UIMessage[] = [
      user("u1", "list them"),
      { id: "a1", role: "assistant", parts: [toolPart] },
      user("u2", "thanks")
    ];
    expect(pruneHistory(messages)).toEqual([
      user("u1", "list them"),
      user("u2", "thanks")
    ]);
  });

  it("the newest user message and anything after it are kept whole", () => {
    const after: UIMessage = {
      id: "a2",
      role: "assistant",
      parts: [toolPart, { type: "text", text: "partial" }]
    };
    const messages: UIMessage[] = [
      user("u1", "a"),
      assistant("a1", "b"),
      user("u2", "c"),
      after
    ];
    const pruned = pruneHistory(messages);
    expect(pruned.at(-2)).toEqual(user("u2", "c"));
    expect(pruned.at(-1)).toEqual(after);
  });

  it(`keeps at most ${CHAT_HISTORY_MAX_MESSAGES} messages, newest first, starting with a user message`, () => {
    const messages: UIMessage[] = [];
    for (let i = 0; i < 30; i++) {
      messages.push(user(`u${i}`, `q${i}`), assistant(`a${i}`, `r${i}`));
    }
    messages.push(user("last", "newest"));
    const pruned = pruneHistory(messages);
    expect(pruned.length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_MESSAGES);
    expect(pruned[0].role).toBe("user");
    expect(pruned.at(-1)).toEqual(user("last", "newest"));
    // Contiguous: the kept messages are the most recent ones.
    const ids = messages.map((m) => m.id);
    const start = ids.indexOf(pruned[0].id);
    expect(pruned.map((m) => m.id)).toEqual(ids.slice(start));
  });

  it(`keeps history within ${CHAT_HISTORY_MAX_CHARS} characters of text`, () => {
    const big = "x".repeat(Math.floor(CHAT_HISTORY_MAX_CHARS / 3));
    const messages: UIMessage[] = [
      user("u1", big),
      assistant("a1", big),
      user("u2", big),
      assistant("a2", big),
      user("u3", "newest")
    ];
    const pruned = pruneHistory(messages);
    const chars = pruned
      .flatMap((m) => m.parts)
      .reduce((n, p) => n + (p.type === "text" ? p.text.length : 0), 0);
    expect(chars).toBeLessThanOrEqual(CHAT_HISTORY_MAX_CHARS);
    expect(pruned.map((m) => m.id)).toEqual(["u2", "a2", "u3"]);
  });

  it("the newest user message is kept even when it alone is over budget", () => {
    const huge = user("u2", "y".repeat(CHAT_HISTORY_MAX_CHARS + 10));
    const pruned = pruneHistory([user("u1", "a"), assistant("a1", "b"), huge]);
    expect(pruned).toEqual([huge]);
  });

  it("does not change its input", () => {
    const messages: UIMessage[] = [
      user("u1", "a"),
      { id: "a1", role: "assistant", parts: [toolPart] },
      user("u2", "b")
    ];
    const copy = structuredClone(messages);
    pruneHistory(messages);
    expect(messages).toEqual(copy);
  });

  it("no messages gives none", () => {
    expect(pruneHistory([])).toEqual([]);
  });
});
