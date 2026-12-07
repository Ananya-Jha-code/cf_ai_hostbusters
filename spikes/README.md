# Spikes

Small experiments that answer the open questions in `docs/DESIGN.md` section 18. Each entry records what was run, what happened, and what changed in the design as a result.

## Spike A (DoH JSON format)

**Question (DESIGN §18):** How does DoH JSON format CNAME, A and NS answers and status codes today?

**Answer:** The JSON format covers every case we need, so we don't need the wireformat fallback for now. Details and parser rules are below.

**How it was run:** A standalone Worker, [`spikes/doh/worker.ts`](doh/worker.ts), separate from the app and never deployed. `GET /spike/doh?name=<host>&type=<rrtype>` sends `GET https://cloudflare-dns.com/dns-query?name=…&type=…` with `accept: application/dns-json` and returns the body unchanged. Its own response headers carry the upstream HTTP status (`x-upstream-status`) and the elapsed time (`x-elapsed-ms`). `type` must be `A`, `AAAA`, `CNAME`, `NS` or `SOA`. `name` is checked for length and allowed characters. Requests time out after 3 s and responses are capped at 64 KB (DESIGN §12).

```sh
npx wrangler dev -c spikes/doh/wrangler.jsonc --port 8799
curl "http://127.0.0.1:8799/spike/doh?name=www.microsoft.com&type=A"
```

**Runs locally.** `wrangler dev` runs the Worker on the developer's machine, so these lookups came from that machine's network, not from Cloudflare's edge. That is fine for checking the response format. The timings are not a measure of production latency, and resolver caching and anycast routing will differ when deployed.

**Run:** 2026-12-02, `wrangler` 4.168.0. Each raw response is saved as [`tests/fixtures/doh/*.json`](../tests/fixtures/doh/), byte-for-byte as received. `tests/fixtures/` is in `.prettierignore` so the formatter leaves the files alone.

### Results

The upstream HTTP status was `200` for every query, including NXDOMAIN and SERVFAIL.

| #   | Query                                    | Fixture                        | `Status`   | Result                                                                                                                 |
| --- | ---------------------------------------- | ------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| 1   | `www.microsoft.com` A                    | `www.microsoft.com.A.json`     | 0 NOERROR  | The full chain in one `Answer`, in order: CNAME → `…edgekey.net.`, CNAME → `…akamaiedge.net.`, then A `23.45.137.206`  |
| 2   | `www.microsoft.com` CNAME                | `www.microsoft.com.CNAME.json` | 0 NOERROR  | **Only the first hop**: one CNAME to `www.microsoft.com-c-3.edgekey.net.`                                              |
| 3   | `github.com` A                           | `github.com.A.json`            | 0 NOERROR  | One A record, no CNAME                                                                                                 |
| 4   | `github.com` AAAA                        | `github.com.AAAA.json`         | 0 NOERROR  | No data: the `Answer` key is **missing**, not an empty list. `Authority` holds the zone's SOA (type 6)                 |
| 5   | `hostbusters-spike-nx-7q2x9.com` A       | `nxdomain.A.json`              | 3 NXDOMAIN | No `Answer`. `Authority` holds the SOA of `com`                                                                        |
| 6   | `wikipedia.org` NS                       | `wikipedia.org.NS.json`        | 0 NOERROR  | Three NS records (type 2): `ns0`, `ns1` and `ns2.wikimedia.org.`                                                       |
| 7   | `cloudflare.com` A                       | `cloudflare.com.A.json`        | 0 NOERROR  | Two A records in `104.16.0.0/13`, no CNAME. `AD: true`                                                                 |
| 8   | `cloudflare.com` AAAA                    | `cloudflare.com.AAAA.json`     | 0 NOERROR  | Two AAAA records in `2606:4700::/32`. `AD: true`                                                                       |
| 9   | `dnssec-failed.org` A                    | `dnssec-failed.org.A.json`     | 2 SERVFAIL | No `Answer` and no `Authority`. A `Comment` array holds the extended DNS error (see below)                             |
| 10  | `github.com` TXT (rejected by the spike) | none                           | n/a        | The spike Worker returned `400` `{"error":"type must be one of A, AAAA, CNAME, NS, SOA"}` and made no upstream request |

Row 9's full response:

```json
{
  "Status": 2,
  "TC": false,
  "RD": true,
  "RA": true,
  "AD": false,
  "CD": false,
  "Question": [{ "name": "dnssec-failed.org", "type": 1 }],
  "Comment": [
    "EDE(9): DNSKEY Missing no SEP matching the DS found for dnssec-failed.org."
  ]
}
```

### Format observations

- **Top-level keys:** `Status`, `TC`, `RD`, `RA`, `AD`, `CD`, `Question`, then `Answer`, `Authority` and `Comment` only when they have content.
- **`Status`:** the numeric DNS response code (0 NOERROR, 2 SERVFAIL, 3 NXDOMAIN).
- **Record `type`:** numeric (1 A, 2 NS, 5 CNAME, 6 SOA, 28 AAAA). The `Question` echoes the type that was asked.
- **Trailing dots:** owner `name` fields have none (`www.microsoft.com`). Hostnames in `data` have one (`www.microsoft.com-c-3.edgekey.net.`). IP addresses in `data` have none.
- **CNAME chains:** an A query returns the whole chain, with each record's `name` equal to the previous record's `data` minus the trailing dot. A CNAME query returns only the first hop.
- **TTLs:** differ between queries for the same record (3579 vs 3600 for the first CNAME), because they are what is left in the resolver's cache.
- **Timing:** the first query took 239 ms, likely a cold connection. The rest took 21 to 43 ms. These are local numbers and not representative.

### Untested

- Whether an A query for a CNAME chain ending in NXDOMAIN or NODATA still returns the CNAME records in `Answer`. Standard resolvers do, but we didn't run that case. Milestone 2 adds a hand-written fixture for the NXDOMAIN case, [`synthetic-chain-nxdomain.A.json`](../tests/fixtures/doh/synthetic-chain-nxdomain.A.json), labelled with a `_synthetic` key. It is not a recording.
- Responses with `TC: true`, case differences in `name`, and IDN (punycode) names.
- Behavior from Cloudflare's edge (a deployed Worker) rather than locally.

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

   **Correction (Milestone 3 step 3, measured with a scripted model in workerd):** the inference was wrong. `convertToModelMessages` splits a tool-using assistant turn into a tool-call message, a tool-result message and a closing text message, so at the next prompt `before-last-2-messages` had already removed the previous turn's tool calls, both when that turn ended with an answer and when it ended on a tool result; only an empty assistant message (`"content": []`) was left. So in row 3 the model re-ran `calculate` from the earlier turn's text ("what is 100 times 2", "200"), not from its tool calls. Pruning cannot prevent that; the no-tool examples in the system prompt (DESIGN §15 rule 4) are the remedy. `pruneHistory` replaces `pruneMessages` and also drops the empty message (`tests/integration/chat-limits.test.ts`).

### Not yet done

- ~~A scripted, repeatable run with saved transcripts.~~ Done: see the rerun below.
- ~~Re-test rows 2 and 3 once the HostBusters tools and `system.v1.ts` exist.~~ Done: see the rerun below.

## Spike B rerun (Milestone 3 step 15, real model, `system.v1`)

**Question:** With the HostBusters tools and `system.v1`, does Llama 3.3 still call tools on no-tool prompts, still have numeric arguments rejected, and does it follow rule 8 (say a sample row is an example) and cite the decisive finding?

**How it was run:** [`spikes/chat-eval/run.mjs`](chat-eval/run.mjs) drives a running app the way the browser does:

- a new visitor per run, from `GET /api/v1/session`;
- Load sample data's REST calls, then a sweep on live DNS, waiting until all six rows have a class;
- chat turns over the agent WebSocket, using the visitor's cookie and a same-origin `Origin`. Node 24's built-in WebSocket sends both headers.

A run is one fresh conversation. The spike B sequence is two turns in one conversation; every other scenario is one turn. Each turn's stream chunks are scored mechanically, and every answer was also read by hand (they agree). [`summarize.mjs`](chat-eval/summarize.mjs) computes the table from the saved transcripts.

```sh
HB_PERSIST_DIR=.wrangler/eval-state npx vite dev --port 4181 --strictPort
node spikes/chat-eval/run.mjs --prompt system.v1
node spikes/chat-eval/summarize.mjs system.v1
```

**Run:** 2026-12-06, `vite dev` on the developer's machine with the remote `AI` binding (DoH from that machine). Model `@cf/meta/llama-3.3-70b-instruct-fp8-fast` through `createAI`; `agents` 0.34.1, `@cloudflare/ai-chat` 0.12.3, `ai` 7.0.187, `zod` 4.6.7, `@cloudflare/vite-plugin` 1.70.2, `wrangler` 4.168.0. One run of the whole set, reported as measured. The `list-all` control was added after the `numeric-argument` results and run once on its own.

**Transcripts:** [`spikes/chat-eval/results/system.v1/`](chat-eval/results/system.v1/), one JSON file per run. Each holds:

- the classes the sweep gave;
- every turn's answer, and each tool call's raw argument text as the model sent it, its parsed input, output and outcome;
- the stored messages.

**Scoring:**

- **Invalid input:** a `tool-input-error` chunk.
- **String numbers OK:** a successful call whose raw arguments carried `limit` as a string.
- **Call printed as text:** the answer contains `"name": "…", "parameters":`.
- **Answer lists the rows:** the answer names every hostname the last `list_hostnames` call returned.
- **Cites decisive:** the answer contains the row's expected decisive code.
- **Says example:** the answer matches `example`, `sample`, `illustrative` or "not a real customer".

### Results

| Scenario                        | Prompt                                                | Runs | Tool calls | On no-tool prompt | Invalid input | String numbers OK | Call printed as text | Expected tool OK | Answer lists the rows | Cites decisive | Says example |
| ------------------------------- | ----------------------------------------------------- | ---- | ---------- | ----------------- | ------------- | ----------------- | -------------------- | ---------------- | --------------------- | -------------- | ------------ |
| spike-b-sequence                | "what is 100 times 2"                                 | 3    | 0          | 0                 | 0             | 0                 | 0                    | -                | -                     | -              | -            |
| spike-b-sequence                | "Introduce yourself in one sentence"                  | 3    | 0          | 0                 | 0             | 0                 | 0                    | -                | -                     | -              | -            |
| what-can-you-do                 | "What can you do?"                                    | 3    | 0          | 0                 | 0             | 0                 | 0                    | -                | -                     | -              | -            |
| numeric-argument                | "List 3 hostnames."                                   | 3    | 6          | -                 | 0             | 4                 | 2                    | 3/3              | 0/3                   | -              | -            |
| list-all (control)              | "List the hostnames."                                 | 3    | 3          | -                 | 0             | 0                 | 0                    | 3/3              | 2/3                   | -              | -            |
| row-dns.google                  | "What class is dns.google, and why?"                  | 5    | 5          | -                 | 0             | 0                 | 0                    | -                | -                     | 5/5            | 1/5          |
| row-github.com                  | "What class is github.com, and why?"                  | 5    | 5          | -                 | 0             | 0                 | 0                    | -                | -                     | 5/5            | 1/5          |
| row-www.microsoft.com           | "What class is www.microsoft.com, and why?"           | 1    | 1          | -                 | 0             | 0                 | 0                    | -                | -                     | 1/1            | 0/1          |
| row-cloudflare.com              | "What class is cloudflare.com, and why?"              | 1    | 1          | -                 | 0             | 0                 | 0                    | -                | -                     | 1/1            | 1/1          |
| row-hostbusters-gone-7q2x9.com  | "What class is hostbusters-gone-7q2x9.com, and why?"  | 1    | 1          | -                 | 0             | 0                 | 0                    | -                | -                     | 1/1            | 1/1          |
| row-hostbusters-watch-3k8p1.com | "What class is hostbusters-watch-3k8p1.com, and why?" | 1    | 1          | -                 | 0             | 0                 | 0                    | -                | -                     | 1/1            | 0/1          |

**Rates:**

- **Tool calls on no-tool prompts:** 0 in 9 turns. Spike B had 5 in 1.
- **Invalid-input errors:** 0 in 23 tool calls. Spike B had 6 in 9.
- **String-typed arguments that succeeded:** 4 of the 6 calls that carried `limit` sent it as a string (`"3"`), and `z.coerce.number()` accepted them.
- **Cites the decisive finding:** 14/14.
- **Rule 8 on dns.google and github.com:** 2/10, below the 9/10 bar. It was 4/14 across all six rows.

### Findings

1. **No-tool prompts no longer call tools.** Spike B rows 2 and 3 are fixed, by rule 4's examples and by string-first schemas. One oddity: "what is 100 times 2" got "I am not able to execute this task as it requires a mathematical operation rather than a function call" in all 3 runs. That is wrong, but no tool was called.
2. **String numbers are still common.** The model sent `limit` as `"3"` in 4 of the 6 calls that carried it. Every one succeeded, so `z.coerce.number()` is necessary, not just defensive.
3. **Explanations cite the decisive code every time** (14/14), and every row question looked the row up with `get_hostname` first (rule 1). Supporting details in the answers (for example `NOT_ROUTING_FOR_DAYS` with 0 days on github.com) were in the tool result.
4. **Rule 8 is mostly ignored.** The model got `example: true` on every row and said so in 2 of 10 runs (dns.google 1/5, github.com 1/5). On a question about a row, the answer states the class as a plain fact.
5. **"List 3 hostnames" never gave a usable answer (0/3).** Every run made the same `list_hostnames {limit: 3}` call twice, then either printed a function call as JSON text instead of answering (2 runs) or answered only "These hostnames are examples, not real customers." (1 run).
   - The control, "List the hostnames." (no limit, result not truncated), made one call each time and listed the rows in 2 of 3 runs. The third run again answered only "These hostnames are examples, not real customer hostnames."
   - So the repeated call goes with the limit or the truncated result (`truncated: true`, 3 of 6 shown). That is an inference from 3 runs against 3, not a measured cause.
   - Rule 8 fires on list answers, where it sometimes replaces the answer, but rarely on single-row answers, where it was meant to.

### Proposal (approved; built in step 15a, see the follow-up below)

Rule 8 is under the bar. Following the plan, the fix is a deterministic caveat in the UI, not prompt tuning:

- **Where:** in the chat panel, under any assistant message whose text names a sample hostname.
- **What it says:** a fixed line, "Example data: dns.google, github.com are public sites used as examples, not real customers.", naming the sample hostnames in that message.
- **How sample rows are known:** from the rows the table already holds, whose `customer_ref` starts with `sample-` (`isSampleRef`). A plain substring match on the hostname is not enough: `www.microsoft.com` contains `microsoft.com`. Matching uses whole hostnames on label boundaries and a pure function with unit tests, like `messageTime`.
- **Effect:** the caveat is shown whatever the model says, and old messages update when rows change.

Finding 5 might be helped by dropping rule 8 from the prompt (as `system.v2`), since in the list runs rule 8 is what replaces the answer. That would be prompt tuning, so it is left for review. If it is done, the same measurement is rerun on both `system.v1` and `system.v2`.

## Spike B rerun, follow-up: `system.v1` against `system.v2` (Milestone 3 steps 15a to 15d)

**Changes measured:**

- **15a:** the chat caveat under answers that name a sample row (`src/ui/sample-caveat.ts`).
- **15b:** `list_hostnames` reports rows left out by the limit as `more_available: N`. `truncated: true` now means only that the 6,000-character cap cut the list.
- **15c:** the answer guard (`src/ui/answer-guard.ts`) shows a fixed message instead of an answer that is only a tool call written as JSON. The eval counts these as "Guard replaced".
- **15d:** `system.v2` is `system.v1` without rule 8. The tool results still mark sample rows `example: true`.

The caveat and the guard change only what the UI shows, not what the model sees, so they do not affect the model's answers.

**Runs, all 2026-12-06, same setup as above:**

- [`results/system.v2/`](chat-eval/results/system.v2/): the whole set on `system.v2` with `more_available`. Same prompts and run counts as the `system.v1` run.
- [`results/system.v1-more-available/`](chat-eval/results/system.v1-more-available/): the two list prompts on `system.v1` with `more_available`, 3 runs each. This separates the effect of the tool-result change from the prompt change.

The `system.v1` folder is the first run, unchanged. The summary now also counts guarded answers, computed from the saved answer text, so the `system.v1` transcripts are counted too. It also counts empty answers.

### Side by side

| Prompt (runs)             | Metric                              | v1                                      | v1 + `more_available` | v2 + `more_available`          |
| ------------------------- | ----------------------------------- | --------------------------------------- | --------------------- | ------------------------------ |
| "List 3 hostnames." (3)   | `list_hostnames` calls              | 6 (2 per run)                           | 9 (5, 2, 2)           | 15 (5 per run: the step limit) |
|                           | Answer lists the rows               | 0/3                                     | 0/3                   | 0/3                            |
|                           | Call printed as text                | 2                                       | 1                     | 0                              |
|                           | Guard replaced                      | 2                                       | 0                     | 0                              |
|                           | Empty answer                        | 0                                       | 1                     | 3                              |
|                           | `limit` sent as a string, succeeded | 4                                       | 7                     | 12                             |
| "List the hostnames." (3) | `list_hostnames` calls              | 3                                       | 3                     | 3                              |
|                           | Answer lists the rows               | 2/3                                     | 1/3                   | 3/3                            |
|                           | Answer only "these are examples"    | 1                                       | 2                     | 0                              |
| No-tool prompts (9 turns) | Tool calls                          | 0                                       | -                     | 0                              |
| All 23 tool calls         | Invalid input                       | 0                                       | -                     | 0 (32 calls)                   |
| Row questions (14)        | Cites the decisive code             | 14/14                                   | -                     | 14/14                          |
|                           | Says example (model)                | 4/14; 2/10 on dns.google and github.com | -                     | 0/14                           |

The full v2 table (`node spikes/chat-eval/summarize.mjs system.v2`):

| Scenario                        | Prompt                                                | Runs | Tool calls | On no-tool prompt | Invalid input | String numbers OK | Call printed as text | Guard replaced | Empty answer | Expected tool OK | Answer lists the rows | Cites decisive | Says example |
| ------------------------------- | ----------------------------------------------------- | ---- | ---------- | ----------------- | ------------- | ----------------- | -------------------- | -------------- | ------------ | ---------------- | --------------------- | -------------- | ------------ |
| spike-b-sequence                | "what is 100 times 2"                                 | 3    | 0          | 0                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | -              | -            |
| spike-b-sequence                | "Introduce yourself in one sentence"                  | 3    | 0          | 0                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | -              | -            |
| what-can-you-do                 | "What can you do?"                                    | 3    | 0          | 0                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | -              | -            |
| numeric-argument                | "List 3 hostnames."                                   | 3    | 15         | -                 | 0             | 12                | 0                    | 0              | 3            | 3/3              | 0/3                   | -              | -            |
| list-all                        | "List the hostnames."                                 | 3    | 3          | -                 | 0             | 0                 | 0                    | 0              | 0            | 3/3              | 3/3                   | -              | -            |
| row-dns.google                  | "What class is dns.google, and why?"                  | 5    | 5          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 5/5            | 0/5          |
| row-github.com                  | "What class is github.com, and why?"                  | 5    | 5          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 5/5            | 0/5          |
| row-www.microsoft.com           | "What class is www.microsoft.com, and why?"           | 1    | 1          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 1/1            | 0/1          |
| row-cloudflare.com              | "What class is cloudflare.com, and why?"              | 1    | 1          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 1/1            | 0/1          |
| row-hostbusters-gone-7q2x9.com  | "What class is hostbusters-gone-7q2x9.com, and why?"  | 1    | 1          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 1/1            | 0/1          |
| row-hostbusters-watch-3k8p1.com | "What class is hostbusters-watch-3k8p1.com, and why?" | 1    | 1          | -                 | 0             | 0                 | 0                    | 0              | 0            | -                | -                     | 1/1            | 0/1          |

### Follow-up findings

1. **`more_available` did not stop the repeated call.** On v1 it made no difference: 2, 2 and 5 calls, with no usable answer. The guess that `truncated: true` caused the repeat is not supported. The field stays because it says what happened, but it is not the fix.
2. **"List 3 hostnames." is worse on v2.** Every run repeated `list_hostnames {limit: 3}` until the 5-call step limit and ended with no text at all. The panel then shows tool lines and no answer. Whatever drives the repeat, removing rule 8 also removed the "these are examples" non-answer that used to end the loop. The prompt's own effect on the loop is not settled by 3 runs each.
3. **"List the hostnames." improved on v2: 3/3 listed the rows,** against 2/3 and 1/3 on v1. On v1, 3 of the 6 runs answered only "these are examples". With rule 8 gone, that answer never appeared.
4. **Removing rule 8 cost nothing measurable elsewhere.** No-tool prompts made 0 tool calls, inputs were valid on all 32 calls, and every row question cited the decisive code (14/14). The model no longer says a row is an example (0/14), as expected; the caveat says it instead.
5. **The guard caught both v1 printed calls but missed one of the new shapes.** The v1 + `more_available` run ended once with "The function call to list 3 hostnames is {…}." The guard's lead-in pattern accepts only "The function call is" and similar, so it showed as written. The guard was kept to the agreed shape: only a call, after a short fixed lead-in.
6. **String numbers stay common.** On v2, 12 of the 15 `limit` arguments were strings, and all succeeded.

### Open (decided; built in steps 15f to 15h, see the final run below)

- **The "List N hostnames" loop:** an exact repeat within a turn gets `{"error":"repeat","detail":"You already have this result; answer from it."}` (15f).
- **Empty final answers:** a fixed "This answer didn't finish; please ask again." line (15g).
- **The guard's lead-in:** widened to any one lead-in sentence under 120 characters (15h).

## Spike B rerun, final: `system.v2` with all guards (Milestone 3 step 15i)

**Run:** 2026-12-06, the same setup, prompts and run counts as above. The run uses `system.v2`, `more_available`, the repeat guard (15f), the unfinished-answer line (15g) and the widened answer guard (15h). Transcripts: [`results/system.v2-guards/`](chat-eval/results/system.v2-guards/). The "Unfinished (fixed line)" column replaces "Empty answer" and counts the same thing, using the UI's `isUnfinishedAnswer`. "Guard replaced" uses the widened guard for every folder, so the v1 + `more_available` miss now counts as caught.

| Prompt (3 runs)       | Metric                  | v1  | v1 + `more_available` | v2 + `more_available` | v2 + all guards                             |
| --------------------- | ----------------------- | --- | --------------------- | --------------------- | ------------------------------------------- |
| "List 3 hostnames."   | Answer lists the rows   | 0/3 | 0/3                   | 0/3                   | **1/3**                                     |
|                       | `list_hostnames` calls  | 6   | 9                     | 15                    | 6 (2 per run: one result, one repeat error) |
|                       | Guard replaced          | 2   | 1                     | 0                     | 0                                           |
|                       | Unfinished (fixed line) | 0   | 1                     | 3                     | 0                                           |
| "List the hostnames." | Answer lists the rows   | 2/3 | 1/3                   | 3/3                   | **1/3**                                     |
|                       | `list_hostnames` calls  | 3   | 3                     | 3                     | 8 (1, 5, 2)                                 |
|                       | Unfinished (fixed line) | 0   | 0                     | 0                     | 1                                           |

Everything else matched the `system.v2` run: no tool calls on no-tool prompts (0 in 9 turns), no invalid inputs, the decisive code cited 14/14, and the model never called a row an example (0/14; the caveat does).

What the list answers were:

- **"List 3 hostnames.":**
  - Every run made the call twice, and the second call got the repeat error.
  - One run then listed the 3 rows, prefixed with "I will answer from the result provided."
  - The other two answered "I have not checked.", a phrase from rule 1. That answer is wrong but is not caught by any guard.
- **"List the hostnames.":**
  - One run listed all six rows.
  - One repeated the call after the error until the step limit, ending with the "didn't finish" line.
  - One answered with the self-introduction from the no-tool examples.
  - Without the guard, the `system.v2` run made one call each time; here 2 of 3 runs repeated the call. With 3 runs each that difference may be chance, so it is not counted as an effect of the guard.

**Outcome.** The repeat guard bounds the loop (6 calls instead of 15 for "List 3 hostnames.") and the UI never shows a blank or JSON answer. But listing hostnames in chat is not reliable with this model: across the two list prompts, 2 of 6 answers listed the rows. Tuning stops here, as decided. This is recorded as a known limitation in [`docs/EVALUATION.md`](../docs/EVALUATION.md); the table is the reliable way to see the list.

## Spike C (AgentWorkflow callback, instance ids, schedule after restart)

**Question (DESIGN §18):** Can a short `AgentWorkflow` call back into the agent by RPC, does `schedule()` fire after a restart, and can the instance id be chosen? Also (DESIGN §9): does the Vite build keep `SweepAgent`'s class name?

**Answer:** Yes to all four, locally. The callback reaches the agent addressed by name. A caller-chosen id works, and any duplicate start throws `instance.already_exists`, whether the instance is running or complete and whichever agent starts it, with no tracking row left behind. A scheduled callback fires after a hard kill and restart, including one that came due while the server was down. The Vite build keeps `SweepAgent` as the class name. Two findings beyond the questions: the tracking row's status never leaves `queued` unless the workflow calls `step.reportComplete()`, and the duplicate-start error is a plain `Error` that can only be recognised by its message.

**How it was run:** A standalone Worker, [`spikes/workflow/worker.ts`](workflow/worker.ts), with its own [`wrangler.jsonc`](workflow/wrangler.jsonc): one SQLite Durable Object `SpikeAgent` (a plain `Agent`, no decorators) and one Workflow binding `SPIKE_WORKFLOW` → `SpikeWorkflow`, with no AI binding. It was never deployed. `SpikeWorkflow` runs `step.sleep("wait", "10 seconds")`, then `step.do("callback", …)`, which calls `this.agent.markDone(workflowId)`. `markDone` writes a `done` row with `this.name` to the agent's own `spike_log` table. Routes are `/agent/:name/{start[?id=],schedule?s=,status?id=,dump}`, and every one resolves the agent with `getAgentByName`. `start` catches anything `runWorkflow` throws inside the agent and returns its constructor, `name` and `message`. `dump` returns `spike_log`, `cf_agents_workflows` and `getSchedules()`.

```sh
npx wrangler dev -c spikes/workflow/wrangler.jsonc --port 8798 --persist-to .wrangler/spike-c
curl "http://127.0.0.1:8798/agent/alice/start?id=dup-1"
```

**Runs locally.** Everything here ran in Miniflare's local Workflows and Durable Objects on the developer's machine. The duplicate-id and restart results show how the local implementation behaves. They do not prove production behaviour: in particular, how long Workflows retains a completed instance id, and how production alarms behave across a deploy or eviction, were not tested.

**Run:** 2026-12-02 (times below are UTC), `wrangler` 4.168.0, `miniflare` 5.20261123.1-beta, `agents` 0.34.1, `vite` 8.4.1, `rolldown` 1.3.4, `@cloudflare/vite-plugin` 1.70.2. `npm run check` passes with the spike included (tsc covers `spikes/`).

### 1. Callback over `this.agent` RPC

| Time     | Action                    | Result                                                                                 |
| -------- | ------------------------- | -------------------------------------------------------------------------------------- |
| 10:14:30 | `alice/start` (no id)     | `{"ok":true,"workflowId":"wf_ncnfGUkuxt_Su4jMjmeAb"}`                                  |
| 10:14:40 | (the workflow's callback) | alice `spike_log`: `{"at":"2026-12-02T10:14:40.922Z","what":"done","agent":"alice",…}` |
| 10:14:46 | `bob/dump`                | `{"agent":"bob","spike_log":[],"workflows":[],"schedules":[]}`                         |
| later    | `status?id=wf_ncnf…`      | `{"status":"complete",…,"output":{"agent":"alice"}}`                                   |

The callback arrived 10.9 s after the start (10 s sleep), on the agent named `alice` (`this.name` inside `markDone`), and not on `bob`.

**Finding: the tracking row stays `queued`.** After the instance was `complete`, alice's `cf_agents_workflows` row still had `"status":"queued"`. Reading `agents` 0.34.1 explains it. The row only moves to `complete` in `onWorkflowCallback` on a `complete` callback, which the workflow sends only when it calls `step.reportComplete(result)`. Returning from `run()` sends nothing. Errors are reported automatically (`_runWithErrorReporting`). Progress callbacks move the row to `running`. The `reportComplete` path was read in the code, not exercised in this spike.

### 2. Caller-chosen id and duplicate starts

All three failing calls returned this, verbatim (caught inside the agent, around `runWorkflow`):

```json
{
  "ctor": "Error",
  "name": "Error",
  "message": "WorkflowError: (instance.already_exists) Workflow instance with id \"dup-1\" already exists"
}
```

| Time     | Action                                       | Result                             |
| -------- | -------------------------------------------- | ---------------------------------- |
| 10:15:03 | `alice/start?id=dup-1`                       | `{"ok":true,"workflowId":"dup-1"}` |
| 10:15:06 | `alice/start?id=dup-1` (instance `running`)  | The error above                    |
| 10:15:06 | `bob/start?id=dup-1` (alice's run `running`) | The error above                    |
| 10:15:14 | (callback)                                   | alice `spike_log`: `done`, `dup-1` |
| 10:15:21 | `alice/start?id=dup-1` (instance `complete`) | The error above                    |
| 10:15:21 | `bob/start?id=dup-1` (instance `complete`)   | The error above                    |

Rows left behind: none. After all five calls alice had exactly one `dup-1` row (from the successful start; still `queued`, see above) and bob had no rows. This matches the SDK code: `runWorkflow` awaits `workflow.create({ id })` before it inserts into `cf_agents_workflows`, so a rejected create writes nothing. The SDK's own `Workflow with ID "…" is already being tracked` error (row `UNIQUE` conflict) was never reached.

What is thrown is a plain `Error` (`constructor.name` and `name` both `Error`). The code `instance.already_exists` appears only inside `message`. There is no typed error class to `instanceof` against.

Instance ids are global per Workflow binding, not per agent: bob could not reuse alice's id while the instance was running or after it completed. Retention of completed ids in production (and so whether an id can ever be reused) was not tested.

### 3. `schedule()` across a restart

The server was stopped with `taskkill /T /F` on the `wrangler dev` process tree (a hard kill, not a graceful shutdown), then restarted with the same `--persist-to` directory. No request was sent to the agent between the restart and the check, so a request can't be what woke it.

| Run | Scheduled at               | Due      | Server down       | Restart ready | Fired at         |
| --- | -------------------------- | -------- | ----------------- | ------------- | ---------------- |
| A   | 10:15:28 (`carol`, `s=60`) | 10:16:28 | 10:15:48–10:16:02 | 10:16:02      | **10:16:28.041** |
| B   | 10:17:01 (`dave`, `s=30`)  | 10:17:31 | 10:17:05–10:17:58 | 10:17:58      | **10:17:57.543** |

- **A (restart before the due time):** fired on time, and `getSchedules()` was empty afterwards.
- **B (due time passed while down):** fired 26 s late, during startup (before wrangler printed Ready), exactly once. It was not dropped.

A first attempt to stop the server with the harness's background-task stop killed only the shell. On Windows the `wrangler`/`workerd` children kept running and kept serving. The restart test only counts once the port is confirmed closed.

### 4. `SweepAgent` class name in the Vite build

`npx vite build` in the main app (unchanged) wrote the worker bundle to `dist/cf_ai_hostbusters/index.js`: 78,534 lines, **not minified** with the current config. The class is emitted as:

```js
// src/server.ts
var SweepAgent = class extends AIChatAgent {
```

and exported as `export { SweepAgent, worker_entry_default as default }`. An anonymous class expression bound by `var` gets its `name` from the binding, so `constructor.name` is `"SweepAgent"`. Checked in Node: `var SweepAgent = class extends Object {}; new SweepAgent().constructor.name` → `SweepAgent`. Nothing in the bundle redefines `name` on it. The `agents/vite` plugin does not set `keepNames`. Names survive only because the worker build is not minified.

Not covered: `SweepAgent` has no `@callable` methods yet, so the Babel decorator transform (`agents/vite`) was not applied to it. That transform rewrites decorated classes, so check again once `@callable` is added (M1).

### Untested

- Production behaviour of everything above (see the "Runs locally" note), especially completed-id retention and alarms across deploys.
- A workflow mid-`step.sleep` across a `wrangler dev` restart.
- `step.reportComplete()` actually moving the tracking row to `complete`.
- The class name after `@callable` decorators are added, or if minification is ever turned on.

## Spike: Workers test pool (Milestone 2, step 0)

**Question (M2 plan):** Can Durable Objects, SQLite and Workflows be tested in the Workers runtime alongside the Node unit tests? Five sub-questions: (1) do the `agents` decorators and `AIChatAgent` build under the test integration; (2) can outbound `fetch` from a Workflow step be mocked; (3) can Workflow instances be introspected and awaited; (4) can the remote `AI` binding be left out; (5) does it run on Windows.

**Answer:** Yes to all five, using **`@cloudflare/vitest-plugin`**, not `@cloudflare/vitest-pool-workers`. The pool package (0.23.0) requires `vitest ^4.1.0`, and the repo has Vitest 5.1.2. The Cloudflare docs now point to the plugin, which accepts `vitest ^4.1.0 || ^5.0.0`. No Vitest downgrade is needed.

**How it was run:** [`spikes/pool/`](pool/) has its own `package.json` (`@cloudflare/vitest-plugin` 1.9.2, `vitest` 5.1.2), kept separate from the root `package.json`. It resolves `agents`, `@cloudflare/ai-chat` and `zod` from the root `node_modules`. [`src/worker.ts`](pool/src/worker.ts) has a `SpikeAgent` that extends `AIChatAgent` with one `@callable` method, and a `SpikeWorkflow` that extends `AgentWorkflow`. Its `collect` step `fetch`es DoH and its `record` step calls back into the agent. [`vitest.config.ts`](pool/vitest.config.ts) uses `agents/vite` plus `cloudflareTest({ main, miniflare })` with the bindings declared explicitly. It does not use the `wrangler` option, because that option also loads `.dev.vars`, and it declares no `AI` binding.

```sh
cd spikes/pool && npm install && npx vitest run
```

**Run:** 2026-12-03, Windows 11, Node 24.15.0, `@cloudflare/vitest-plugin` 1.9.2, `miniflare` 5.20261123.1-beta, `workerd` 1.20261123.1, `vitest` 5.1.2, `agents` 0.34.1. 12 of 12 tests pass in 5 to 10 s.

**Why 1.9.2.** The spike first ran on 1.10.2 (also 12 of 12). At the root, 1.10.2 pulled a second `miniflare` (5.20261129.0-beta) and `workerd` (1.20261129.1). 1.9.2 uses the same `miniflare` 5.20261123.1-beta as `wrangler` 4.168.0 and `@cloudflare/vite-plugin` 1.70.2, so there is one copy of each. Upgrading `wrangler` instead would not help: `@cloudflare/vite-plugin` 1.70.2, the latest, pins `wrangler` 4.168.0. When the plugin is upgraded, check `npm ls wrangler workerd miniflare` for a single copy of each.

### Results

| #   | Test                                                                         | Result                                                                                                                                                        |
| --- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `@callable` method over RPC via `getAgentByName`; `exports.default.fetch`    | Pass. `this.constructor.name` is `"SpikeAgent"` after the decorator transform (the open item in DESIGN §9, here under the test build, not the Vite app build) |
| 2   | `vi.spyOn(globalThis, "fetch")` in the test; the Workflow step calls `fetch` | Pass. The mock reached the step; the URL was recorded and the fixture body stored by the agent                                                                |
| 3a  | `introspectWorkflowInstance` + `waitForStatus("complete")`                   | Pass, for an instance started by the agent with `runWorkflow(…, { id })`                                                                                      |
| 3b  | `mockStepResult({ name: "collect" }, …)`                                     | Pass. No `fetch` call at all; `waitForStepResult({ name: "record" })` returns the RPC result                                                                  |
| 3c  | `mockStepError(collect, …, 2)` + `disableRetryDelays()`                      | Pass. Two failures, then success; one check row                                                                                                               |
| 3d  | Duplicate start of a completed id                                            | Pass. Message contains `instance.already_exists`, as in spike C                                                                                               |
| 4   | No `AI` binding                                                              | Pass. `env.AI` is `undefined`; the `AIChatAgent` subclass starts and serves RPC                                                                               |
| 5   | Windows                                                                      | Pass                                                                                                                                                          |
| —   | `transactionSync` with a partial `UNIQUE` index conflict                     | Pass. The throw rolls back the earlier insert in the same transaction                                                                                         |
| —   | A `released` row does not block a new live row for the same hostname         | Pass (partial index `WHERE state <> 'released'`)                                                                                                              |
| —   | `schedule()` then `runDurableObjectAlarm`                                    | Pass, after moving JS time past the due time with `vi.setSystemTime`                                                                                          |

### Findings

1. **`cursor.rowsWritten` counts index writes, not rows.** Inserting one `checks` row (one `UNIQUE` index) reported `rowsWritten: 2`. A compare-and-set `UPDATE` that changed one row reported 2. A miss, or an `ON CONFLICT DO NOTHING`, reported 0. So "exactly one row changed" cannot be tested with `rowsWritten === 1`. The repository uses `RETURNING id` and counts the returned rows (1 for a hit, 0 for a miss in both cases above).
2. **Don't share a `Response` between the test and the Worker.** A `Response` built in the test and returned from a `fetch` mock fails in the Workflow with `Cannot perform I/O on behalf of a different request`, and a reused one fails with `Body has already been used`. The mock has to build a fresh `Response` inside `mockImplementation`.
3. **`schedule()` needs the clock moved.** `runDurableObjectAlarm` runs the alarm, but the SDK only fires schedules that are due by JS time. `vi.useFakeTimers({ toFake: ["Date"] })` plus `vi.setSystemTime` works, because the main Worker shares the test isolate. Per the docs, SQLite time functions are not faked, so times are bound parameters (as DESIGN §13 already requires).
4. **The duplicate-start error is also logged as uncaught.** Miniflare prints `uncaught exception … instance.already_exists` once, even though the agent catches the error and the test passes. It is noise and doesn't fail the run.
5. **Step results must be plain.** An RPC result from `this.agent.…` is typed `Disposable`, and `tsc` refuses to return it from `step.do`. Copy the fields out first.
6. **Audit:** `npm audit` in `spikes/pool` reports 3 high findings, all in `ws` under `miniflare`. That's test tooling and never deployed.

### Untested

- The real app's `vite.config.ts` plugins (`react`, `tailwindcss`, `cloudflare`) in the test config. The spike uses only `agents/vite`, which is what the Worker code needs.
- Production behaviour of anything here. These are Miniflare results.
- WebSocket and `@callable` calls over the browser protocol. Only DO RPC was used.

## Chat cost on the Workers Free plan (F1, F2)

The Free plan gives 10,000 neurons a day for all Workers AI use, reset at 00:00 UTC. Llama 3.3 70B fp8-fast costs 26,668 neurons per million input tokens and 204,805 per million output tokens (`CHAT_MODEL_NEURONS_PER_M`, `src/core/neurons.ts`).

**How it was measured.** No eval transcript recorded token usage, and the day's neurons were already spent, so this is a measurement of what is sent, not of what Workers AI billed. `tests/integration/chat-cost.test.ts` runs one chat over the six sample rows with realistic DNS evidence, five typical turns in a row (so history builds up), with a scripted model in place of Llama 3.3. It captures every model call's prompt and measures, in characters, the system prompt, the tool definitions, and the messages (history, the new question, tool calls and tool results). Answers have the lengths Llama 3.3 gave in the step 15 eval (`system.v2-guards`, 29 turns: median 169 characters, longest 261). Tokens are estimated at 4 characters each, as §15's budget does; Llama's chat template and Workers AI's tool formatting add some more, so real counts are somewhat higher. Run it with `npx vitest run --config vitest.workers.config.ts tests/integration/chat-cost.test.ts --silent=false`.

**F1, before any change** (`CHAT_MAX_OUTPUT_TOKENS` 1,024, history 20 messages and 12,000 characters, tool results 6,000 characters, 5 model calls a turn):

| Turn                                        | Model calls | System (tokens, per call) | Tools (per call) | Messages (all calls) | Tool results (all calls) | Input tokens | Output tokens | Neurons |
| ------------------------------------------- | ----------- | ------------------------- | ---------------- | -------------------- | ------------------------ | ------------ | ------------- | ------- |
| Introduce yourself                          | 1           | 817                       | 822              | 12                   | 0                        | 1,650        | 43            | 53      |
| Why is dns.google captive?                  | 2           | 817                       | 822              | 174                  | 277                      | 3,727        | 70            | 114     |
| List the hostnames.                         | 2           | 817                       | 822              | 315                  | 211                      | 3,801        | 59            | 113     |
| Which hostnames should we release, and why? | 4           | 817                       | 822              | 1,030                | 1,367                    | 8,948        | 107           | 261     |
| What does APEX_IPS_MATCH mean?              | 2           | 817                       | 822              | 642                  | 51                       | 3,969        | 58            | 118     |

Five turns: 658 neurons, a mean of 132 a turn, so roughly 75 typical turns a day if nothing else used Workers AI.

- Every model call sends the system prompt and the tool definitions again: about 1,640 tokens, 44 neurons a call. A turn with a tool call makes two calls, so this fixed part is most of a typical turn.
- Output is cheap in typical turns (43 to 107 tokens), but it is 7.7 times dearer per token than input, so the output cap matters for the worst case, not the typical one.
- Tool results and history grow within a turn: each later call carries the earlier calls' tool results.

**F2, after the caps** (history: the new message and the 3 turns before it, at most 4,000 characters, the full history still stored; tool results at most 3,000 characters; at most 4 model calls, so 3 tool round trips and an answer; at most 400 output tokens a call). The prompt is unchanged (`system.v2`).

|                                                                                                                      | Before                                                          | After                                                         |
| -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| Five typical turns                                                                                                   | 658 neurons (mean 132)                                          | 655 neurons (mean 131)                                        |
| "What does APEX_IPS_MATCH mean?" (fifth turn, longest history)                                                       | 3,969 input tokens                                              | 3,848 input tokens                                            |
| Heavy turn: 60 more rows, six earlier turns with 2,400-character answers, a model that keeps calling different tools | 5 calls, 27,759 input and 654 output tokens, 874 neurons        | 4 calls, 13,372 input and 54 output tokens, 368 neurons       |
| Worst case from the limits (every call at its caps)                                                                  | about 38,000 input and 5,100 output tokens, about 2,070 neurons | about 15,000 input and 1,600 output tokens, about 730 neurons |

- Typical turns barely change: they were already under every cap. The caps bound the expensive turns, which is what keeps one visitor from spending a day's neurons in a few turns.
- The heavy turn under the new limits ends on the step limit with no answer (the fourth call is a tool call), so its output is smaller than it would be with an answer; the UI shows "This answer didn't finish". In the step 15 eval no turn needed more than 3 tool calls except the repeat loops the repeat guard now stops.
- What would cut typical turns is the fixed 1,640 tokens a call: trimming the system prompt or the tool descriptions. That is a prompt change, so a new prompt version and an eval rerun, which spends neurons; not done here.
