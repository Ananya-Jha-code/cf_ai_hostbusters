# Spikes

Small experiments that answer the open questions in `docs/DESIGN.md` section 18. Each entry records what was run, what happened, and what changed in the design as a result.

## Spike B (informal chat test)

**Question (DESIGN §18):** Does Llama 3.3 complete a tool-call round trip through the chosen provider version cleanly?

**How it was run:** By hand, in the browser chat of the unmodified starter (`src/server.ts`, demo tools `getWeather`, `getUserTimezone`, `calculate`, `scheduleTask`), on `npm run dev` with the remote `AI` binding. The three prompts below were sent in order in one conversation. Inputs, tool calls and errors are copied from the browser. It is informal because it is not a scripted, repeatable run.

**Versions:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` through `createAI({ binding: env.AI })` from `agents/models/ai-sdk`; `agents` 0.34.1, `@cloudflare/ai-chat` 0.12.3, `ai` 7.0.187, `zod` 4.6.7, `@cloudflare/vite-plugin` 1.70.2, `wrangler` 4.168.0.

**Relevant starter config:** `calculate` takes `a` and `b` as `z.number()`. History goes through `pruneMessages` with `toolCalls: "before-last-2-messages"`.

**Screenshot:** [`docs/images/spike-b-chat.png`](../docs/images/spike-b-chat.png) (row 1 only)

### Results

| #   | Input                                | Tool calls                    | Verdict                              |
| --- | ------------------------------------ | ----------------------------- | ------------------------------------ |
| 1   | "What is the weather in Sunnyvale?"  | 1 `getWeather`, succeeded     | Pass: `createAI` works               |
| 2   | "what is 100 times 2"                | 3 `calculate`: 2 failed, 1 ok | Fail: numbers sent as strings        |
| 3   | "Introduce yourself in one sentence" | 5 `calculate`: 4 failed, 1 ok | Fail: tool calls on a no-tool prompt |

#### Row 1: "What is the weather in Sunnyvale?"

`getWeather` input:

```json
{ "city": "Sunnyvale" }
```

Output:

```json
{
  "city": "Sunnyvale",
  "temperature": 25,
  "condition": "cloudy",
  "unit": "celsius"
}
```

Reply: "The current weather in Sunnyvale is cloudy with a temperature of 25 degrees Celsius."

No duplicated tokens in the streamed text or the tool-call arguments.

#### Row 2: "what is 100 times 2"

Calls 1 and 2 failed, each with:

```text
AI_InvalidToolInputError: Invalid input for tool calculate:
AI_TypeValidationError: Type validation failed: Value:
{"a":"100","b":"2","operator":"*"}. Error message: expected number,
received string (paths a and b).
```

Call 3 succeeded with input `{"a":100,"b":2,"operator":"*"}` and result `200`.

#### Row 3: "Introduce yourself in one sentence"

The prompt needs no tool. The model made 5 `calculate` calls before answering:

- Calls 1 to 4 failed with the same `AI_InvalidToolInputError` as row 2, each with the args `{"a":"100","b":"2"}` copied from the previous turn.
- Call 5 succeeded with result `200`.
- The model then answered with a two-clause introduction.

The model re-ran the previous turn's tool call from history. No call in this turn was related to the prompt.

### Conclusions

1. `createAI` does not have the duplicated-token bug that ruled out `workers-ai-provider` (DESIGN §15). It stays the provider.
2. Llama 3.3 sends numbers as strings. Each rejected call costs a step and Neurons, so schemas must accept strings: `z.coerce.number()` for numbers, strings or string enums for everything else, and no boolean arguments (DESIGN §15).
3. Llama 3.3 calls tools on general questions. No-tool examples in the system prompt are required, and the eval measures "tool calls on no-tool prompts" (DESIGN §15 rule 4, §19).
4. History replay drives tool calls on unrelated prompts. In row 3 the model repeated the previous turn's `calculate` call four times on a prompt that needed no tool. This is a reason to prune old tool calls from history, which DESIGN §15 already does. In this run the starter's setting `toolCalls: "before-last-2-messages"` still kept the previous turn's tool calls: at row 3 the last two messages are the row 2 assistant turn and the new prompt. That is an inference from the setting, not something measured.

### Not yet done

- A scripted, repeatable run with saved transcripts. The starter's demo tools are left unchanged for now.
- Re-test rows 2 and 3 once the HostBusters tools and `system.v1.ts` exist.
