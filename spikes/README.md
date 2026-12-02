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

- Whether an A query for a CNAME chain ending in NXDOMAIN or NODATA still returns the CNAME records in `Answer`. Standard resolvers do, but we didn't run that case.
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

### Not yet done

- A scripted, repeatable run with saved transcripts. The starter's demo tools are left unchanged for now.
- Re-test rows 2 and 3 once the HostBusters tools and `system.v1.ts` exist.
