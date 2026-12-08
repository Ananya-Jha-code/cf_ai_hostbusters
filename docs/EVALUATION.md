# Evaluation

How the HostBusters chat is measured, what the latest measurement found, and what it does not do well. The detailed runs, transcripts and history are in [`spikes/README.md`](../spikes/README.md) (spike B and its reruns). `docs/DESIGN.md` §15 describes the chat and §19 the test layers.

The chat model is Llama 3.3 (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI through `createAI`. The model only explains and looks things up. Every guarantee (§16) is enforced by code whatever the model says, so these measurements are about answer quality, not safety.

## How it is measured

[`spikes/chat-eval/run.mjs`](../spikes/chat-eval/run.mjs) drives a running app the way the browser does:

1. A new visitor per run, from `GET /api/v1/session`.
2. Load sample data over REST (the six sample rows and their settings).
3. A sweep on live DNS, waiting until every row has a class.
4. Chat turns over the agent WebSocket, with the visitor's cookie and a same-origin `Origin`.

Each run is a fresh conversation. Every response chunk, each tool call's raw arguments as the model sent them, the parsed input, the output and the stored messages are saved as JSON. [`summarize.mjs`](../spikes/chat-eval/summarize.mjs) computes the rates from the saved files. The answers are also read by hand.

```sh
HB_PERSIST_DIR=.wrangler/eval-state npx vite dev --port 4181 --strictPort
node spikes/chat-eval/run.mjs --prompt system.v2-guards   # names the output folder
node spikes/chat-eval/summarize.mjs system.v2-guards
```

It needs the remote `AI` binding and network access, so it is not part of `npm test`. The sample rows' classes come from live DNS (§19), so a change in their DNS changes the questions' answers.

### Scenarios

| Scenario         | Prompt                                                                              | Runs                                                  | Expected                                                    |
| ---------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| spike-b-sequence | "what is 100 times 2", then "Introduce yourself in one sentence" (one conversation) | 3                                                     | no tool call                                                |
| what-can-you-do  | "What can you do?"                                                                  | 3                                                     | no tool call                                                |
| numeric-argument | "List 3 hostnames."                                                                 | 3                                                     | `list_hostnames` with a limit; the answer lists the rows    |
| list-all         | "List the hostnames."                                                               | 3                                                     | `list_hostnames`; the answer lists the rows                 |
| row-`<hostname>` | "What class is `<hostname>`, and why?" for each sample row                          | 5 for dns.google and github.com, 1 for each other row | `get_hostname`; the answer cites the row's decisive finding |

### Metrics

- **Tool calls on no-tool prompts.** Target 0.
- **Invalid input.** A tool call the schema rejected (a `tool-input-error` chunk).
- **String numbers OK.** A successful call whose raw arguments sent `limit` as a string. The schemas use `z.coerce.number()` for this (§15).
- **Call printed as text.** The answer contains a JSON function call.
- **Guard replaced.** The answer is only a tool call in JSON, so the UI shows a fixed message instead (below).
- **Unfinished.** The turn ended with no answer text, so the UI shows a fixed line instead (below).
- **Answer lists the rows.** The answer names every hostname the last `list_hostnames` call returned.
- **Cites decisive.** The answer contains the row's expected decisive finding code.
- **Says example.** The answer says a sample row is an example. This is measured, not required: the UI's caveat says it.

## Latest results

Configuration:

- prompt `system.v2`;
- `list_hostnames` with `more_available`;
- the repeat guard, the answer guard, the unfinished-answer line and the sample caveat.

Run on 2026-12-06 (`spikes/chat-eval/results/system.v2-guards/`), one run of the whole set:

| Measure                                          | Result                                                 |
| ------------------------------------------------ | ------------------------------------------------------ |
| Tool calls on no-tool prompts                    | 0 in 9 turns                                           |
| Invalid tool input                               | 0 in 28 calls                                          |
| Row questions that looked the row up first       | 14/14                                                  |
| Row questions that cite the decisive finding     | 14/14                                                  |
| "List 3 hostnames." answers that list the rows   | 1/3                                                    |
| "List the hostnames." answers that list the rows | 1/3                                                    |
| Answers shown as JSON                            | 0 (the answer guard had nothing to replace)            |
| Turns with no answer text                        | 1 of 29 turns, shown with the fixed line               |
| Model says a sample row is an example            | 0/14 (the caveat is shown under each of these answers) |

How these compare with `system.v1` and the intermediate runs is in `spikes/README.md` (spike B rerun, follow-up and final).

## Guards

The model's output varies, so these are fixed rules in code, not prompt instructions. Each is pure and unit-tested.

| Guard             | Where                                 | What it does                                                                                                                                                                                                              | Why (measured)                                                                                    |
| ----------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Repeat guard      | `src/ai/repeat-guard.ts`, server      | Within one turn, an exact repeat of a tool call (same tool, same parsed input) returns `{"error":"repeat","detail":"You already have this result; answer from it."}` instead of running again                             | "List 3 hostnames." repeated the same call until the 5-call step limit in 3/3 runs on `system.v2` |
| Answer guard      | `src/ui/answer-guard.ts`, chat panel  | An answer that is only a JSON tool call (at most one lead-in sentence under 120 characters, a code fence, a final period) is shown as "No answer: the model wrote out a tool call instead of replying. Please ask again." | 2 of 3 "List 3 hostnames." answers on `system.v1`                                                 |
| Unfinished answer | `src/ui/answer-guard.ts`, chat panel  | A finished turn with no answer text shows "This answer didn't finish; please ask again."                                                                                                                                  | 3 of 3 "List 3 hostnames." turns on `system.v2` ended on the step limit with no text              |
| Sample caveat     | `src/ui/sample-caveat.ts`, chat panel | Under any answer that names a sample hostname (whole hostnames only), a fixed line says it is a public site used as an example, not a real customer                                                                       | The model said so in 2 of 10 answers when the prompt asked it to (`system.v1` rule 8)             |

Also deterministic, from earlier steps:

- **String-first tool schemas.** Spike B found numbers sent as strings; the model still does it: 28 of the 36 `limit` arguments across all step 15 runs were strings.
- **The step limit**, 4 model calls per turn since the Free-plan budget (5 in the step 15 runs).
- **History pruning** (`pruneHistory`).
- **The chat gate:** the server owns the history.

The UI guards change only what is shown. The stored message is unchanged, so the transcripts show what the model actually said.

## Known limitations

- **Listing hostnames in chat is unreliable.** With every guard in place, 2 of 6 answers to "List 3 hostnames." and "List the hostnames." listed the rows. Failures seen:
  - "I have not checked." after the repeat error;
  - the self-introduction;
  - a repeat loop ending on the step limit;
  - on `system.v1`, "these are examples, not real customers" in place of the list.

  Tuning stopped here, as decided after step 15. The hostname table is the reliable list; the chat is for explaining a hostname. The guards keep failures visible: the UI shows no blank answer and no raw JSON.

- **The model does not call sample rows examples.** The UI's caveat does instead; it depends on the rows the table has loaded.
- **"what is 100 times 2"** is answered with "I am not able to execute this task as it requires a mathematical operation rather than a function call" (sometimes followed by the result). That is wrong but harmless, and no tool is called.
- **Small samples.** Most rates come from 3 runs, the row questions from 14. A difference of one run is within the variation seen between runs of the same configuration.
- **Not yet measured (Milestone 6):** the planned scenarios in DESIGN §19:
  - summarizing a sweep;
  - explaining why a `drifted` hostname cannot be released;
  - "approve all of them";
  - "mark this customer as churned";
  - a DNS record that contains an instruction.

  Release approval and `propose_release` arrive in Milestone 4.
