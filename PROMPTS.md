# Prompts

Claude (claude.ai) for research and design, Claude Code in VS Code (Opus 5.5) for implementation.

From session 2 on, prompts are copied verbatim from `prompts/raw-log.md`, in order, with editor context tags removed. Session 1 was not logged and is reconstructed from saved transcripts. Timestamps are UTC. Notes in italics say what happened after a prompt.

## Phase 0: Research and design

_TODO: to be filled in._

## Milestone 0

### Session 1 (not logged)

The first Claude Code session's prompts were not logged. VS Code was opened on the parent folder, so `.claude/settings.json`, and with it the prompt-logging hook, was not loaded. The prompts below are reconstructed from saved transcripts, in order. Quoted blocks are the prompt text; the others are summaries.

#### 1. Scaffold (summary)

The scaffold prompt from the build guide: scaffold from Cloudflare's agents-starter without overwriting `docs/`, `CLAUDE.md`, `.claude/`, `LICENSE` or `README.md`; rename the agent to `SweepAgent`; add the Workers AI binding; put `.dev.vars` in `.gitignore`; plan first.

_Wrong template: `create-cloudflare` with `--template cloudflare/agents-starter` silently produced a Hello World worker, twice, on Windows. Claude caught it by inspecting `package.json`, then cloned the starter directly (commit `4ea6a72`) and confirmed nothing of mine was overwritten._

#### 2.

```text
I created the .claude folder
```

#### 3.

```text
where is the gitignore file? create it
```

#### 4.

```text
need to specifically use llama-3.3
```

#### 5.

```text
Fixes before committing: rename the worker to cf-ai-hostbusters in
wrangler.jsonc; add .gitattributes with "* text=auto eol=lf"; then tell
me which npm audit findings affect code deployed to Cloudflare versus
local dev tooling only. Don't change dependency versions yet. Don't
format until I say.
```

_Audit triage: I asked for deployed vs dev-only findings instead of running `npm audit fix`. Claude built the app and searched the bundles: none of the 4 critical findings reached the worker or browser bundle._

#### 6. "Go ahead, in this order" (summary)

Non-breaking fixes for zod, fast-uri and nanoid; upgrade `agents` to latest with `@cloudflare/ai-chat`; remove MCP; re-run checks and audit; give me the dev command.

_AI SDK 7 conflict: every `agents` release from 0.25 needs AI SDK 7's provider package, which the changelog didn't make clear. Claude proved it by test-resolving both version sets in empty folders. I chose AI SDK 7 so the spikes run on the stack we ship._

#### 7. AI SDK 7 (excerpt)

Chose "Move to AI SDK 7", then:

```text
Go with AI SDK 7. Before changing code, check whether workers-ai-provider
4.0.1 fixes the duplicated streaming token bug reported against 4.0.0
(cloudflare/ai issue 663)...
```

#### 8. Decisions (summary)

Replace `workers-ai-provider` with `createAI`; record the findings in DESIGN §9, §10, §14 and §15; read the two CI workflows; upgrade oxfmt, then format; report the worker size against the Free plan limit.

_Duplicated tokens: PR #663 showed `workers-ai-provider` duplicates tokens with Llama 3.3 on our exact setup, the fix was never merged, and the package is deprecated. Switched to `createAI`; spike B confirmed it streams cleanly._

_Formatter changing meaning: oxfmt reformatted the finding shape in DESIGN §13 as TypeScript, turning it into a comma expression. Claude caught it with a text-only diff, restored it, and marked the block as `text` so the formatter skips it._

### Session 2 (session 53d61135)

#### 2026-12-02 06:48

```text
Read .claude/CLAUDE.md and docs/DESIGN.md for context. We're finishing
Milestone 0 setup. Fixes:
1. sanity-check.yml: pin actions/setup-node@v7 with node-version: 22.
2. semgrep.yml: replace "pip install --user" with pipx (available on
   ubuntu-slim) so the install step won't fail. Keep the version pin.
3. Upgrade wrangler and @cloudflare/vite-plugin to their latest compatible
   versions (dev tools only). Then re-run the build, dry-run deploy,
   npm run check and npm audit, and confirm `npm run dev` still starts.
No other version changes. No commits yet.
```

#### 2026-12-02 08:17

```text
I ran the chat test. Results:
no duplicated tokens with createAI, getWeather ran end to end
Llama 3.3 sent numeric tool aargs as strings, zod rejected twice, succeeded on third attempt
Introduce yourself question triggered 5 calculate calls before answering

Dont fix demo tools yet, instead
1. create spikes/README.md with a "Spike B (informal chat test)" section recording these results, with the exact inputs and errors above
2. Update DESIGN.md section 15, tool inputs use z.coerce for numbers and string-first schemas, the no-tool examples are now required, not optional, citing this finding. Section 19 add

"introduce yourself"
   and "what can you do?" as no-tool eval scenarios, with the metric
   "tool calls on no-tool prompts".
Then answer your earlier questions: yes, update allowScripts; yes, run
plain npm audit fix (no --force), then re-run check, build and dry-run.
No commits yet.
```

_Spike B: `createAI` streamed with no duplicated tokens. Llama 3.3 sent numeric tool arguments as strings and made tool calls on a prompt that needed none, which led to `z.coerce` and string-first schemas, required no-tool examples, and the "tool calls on no-tool prompts" metric._

_Accepted advisories: plain `npm audit fix` only, no `--force`. What remains is `ws` via wrangler, miniflare and the Vite plugin (dev server only; the only fix is a breaking downgrade) and low-severity katex, mermaid and streamdown (installed, not bundled). Nothing remaining is in deployed code._

#### 2026-12-02 08:30

```text
Yes to all three allowScripts updates. Keep the no-boolean rule.

Here are the exact spike B details from the browser, swap them into
spikes/README.md and remove the "not recorded" caveats for these:

Row 1 input: "What is the weather in Sunnyvale?"
  getWeather input {"city":"Sunnyvale"}, output
  {"city":"Sunnyvale","temperature":25,"condition":"cloudy","unit":"celsius"},
  reply: "The current weather in Sunnyvale is cloudy with a temperature of 25
  degrees Celsius." No duplicated tokens.

Row 2 input: "what is 100 times 2"
  2 failed calculate calls, each:
  AI_InvalidToolInputError: Invalid input for tool calculate:
  AI_TypeValidationError: Type validation failed: Value:
  {"a":"100","b":"2","operator":"*"}. Error message: expected number,
  received string (paths a and b).
  3rd call {"a":100,"b":2,"operator":"*"} succeeded, result 200.

Row 3 input: "Introduce yourself in one sentence"
  5 calculate calls: 4 failed with the same error and the same args
  {"a":"100","b":"2"} (repeating the previous turn), the 5th succeeded with
  result 200, then the model answered with a two-clause introduction.
  So the model re-ran the previous turn's tool call from history.

Add that last observation as a conclusion: history replay drives tool
calls on unrelated prompts, so pruning old tool calls from history matters
(DESIGN section 15 already prunes; note this as a reason). The browser
screenshot will be saved as docs/images/spike-b-chat.png.
No commits yet.
```

_Exact inputs and errors replaced the "not recorded" caveats. The new conclusion: the model replayed the previous turn's tool call from history, which is a reason to prune old tool calls._

#### 2026-12-02 08:40

```text
Save the screenshot as docs/images/spike-b-chat.png.
```

#### 2026-12-02 08:43

```text
run git push
```

#### 2026-12-02 08:47

```text
Yes. Create branch m0-setup and make three commits, showing me the staged
file list before each:
1. "chore: Claude Code setup, prompt logging, line endings": .claude/
   (CLAUDE.md, settings.json, hooks/), .gitattributes, prompts/.
   Exclude .claude/settings.local.json if it exists.
2. "M0: scaffold from cloudflare/agents-starter; agents 0.34, AI SDK 7,
   createAI, MCP removed, CI fixes, dev tools upgraded": everything except
   docs/, spikes/ and the files in commit 1.
3. "docs: design updates and spike B results": docs/ and spikes/.
Before committing, confirm .gitignore covers .dev.vars, .wrangler/, dist/
and node_modules/, and grep the staged files for "token", "secret" and my
account id. Then push the branch to origin and give me the link to open
a pull request.
```

_Three commits on `m0-setup` (`afa6edf`, `121928b`, `39eb9d5`), merged as PR #1._

#### 2026-12-02 09:12

```text
Read .claude/CLAUDE.md and docs/DESIGN.md sections 12 and 18. First, add
.claude/settings.local.json to .gitignore.

Then spike A: add a temporary route GET /spike/doh?name=<host>&type=<rrtype>
that queries https://cloudflare-dns.com/dns-query with
accept: application/dns-json and returns the raw JSON. Keep it under
spikes/ and out of the main code paths. Plan first. Then tell me which
5 hostnames to test that cover: a CNAME chain, an A-only name, NXDOMAIN,
an NS lookup, and a name on Cloudflare.
```

#### 2026-12-02 09:13

```text
Approved: standalone spike Worker, and save raw responses as
tests/fixtures/doh/*.json. Add three cases:
1. www.microsoft.com with type CNAME (DESIGN §12 queries CNAME per hop;
   record whether only the first hop comes back).
2. dnssec-failed.org type A, expected SERVFAIL (Status 2); record what
   the response looks like.
3. One rejected input (type=TXT) to show the allowlist works.
Note in spikes/README.md that the spike runs locally, so lookups originate
from my machine, not Cloudflare's edge; fine for format, not for latency.
After recording, list any DESIGN.md §12 changes the results imply, but
ask before editing it.
```

_Spike A findings:_

- _DoH JSON is enough._
- _A CNAME query returns only the first hop, while an A query returns the whole chain._
- _A NODATA answer omits the `Answer` key rather than sending an empty list._
- _SERVFAIL arrives as HTTP 200 with `Status` 2 and an EDE `Comment`._

#### 2026-12-02 09:20

```text
Make all five §12 edits. For SERVFAIL: no retry within a check; record
as dns_error, cache at most 10 s, and rely on the dns_error cadence in §14
(1 m, 5 m, 15 m). Only network errors and HTTP 5xx get the one immediate
retry. Don't extend spike A; instead add to §19 that Milestone 2 includes a
hand-written fixture for a CNAME chain ending in NXDOMAIN, labelled as
synthetic. Update §18 to mark spike A done. Then run npm run check, show
me git status, and commit on branch m0-spikes:
"spike A: DoH JSON format confirmed; fixtures; DESIGN §12 updated".
Don't push yet.
```

_Committed as `6362201`._

### Session 3 (session fe015f5f)

#### 2026-12-02 10:08

```text
Read .claude/CLAUDE.md and docs/DESIGN.md sections 9, 14 and 18. Spike C,
on branch m0-spikes.

Build it like spike A: a standalone Worker under spikes/workflow/ with its
own wrangler.jsonc (a minimal Agent subclass as a SQLite Durable Object,
one Workflow binding, no AI binding), run locally with wrangler dev so no
login is needed. The main app stays untouched.

Answer these, recording exact outputs:
1. A minimal AgentWorkflow from agents/workflows sleeps 10 s, then calls an
   agent method over this.agent RPC that writes "done" to the agent's
   SQLite. Does the callback arrive, and on the agent addressed by name?
2. runWorkflow with a caller-chosen id: start the same id twice while it's
   running, and again after it has completed. Record exactly what is thrown
   each time, and whether a cf_agents_workflows row is left behind.
3. schedule() a callback 60 s out, stop wrangler dev, restart it, and
   check whether the callback still fires. You can do the restart
   yourself.
4. Against the main app: run vite build and confirm SweepAgent's
   constructor.name is preserved in the output.
Plan first. Afterwards: record results in spikes/README.md, list the
DESIGN.md changes they imply (ask before editing), and don't commit yet.
```

#### 2026-12-02, about 10:12 (missing from `raw-log.md`; recovered from the session transcript)

```text
Approved, with three notes:
1. Spike A *was* type-checked: tsconfig has no include, so tsc covered
   spikes/doh/worker.ts. Same will apply to spikes/workflow/worker.ts;
   make sure npm run check passes with it. There's no npm test script yet,
   so skip that.
2. For question 2, also start dup-1 from bob while alice's run with that id
   exists. Workflow instance ids are global per binding, not per agent;
   record what happens, since DESIGN §14 builds ids from the visitor id.
3. Keep the note that local results don't prove production behaviour, for
   both the restart and the duplicate-id tests.
Go ahead.
```

_Corrected Claude's plan, which wrongly said spike A was not type-checked._

_Spike C findings:_

- _The callback reached the agent addressed by name._
- _A duplicate id throws a plain `Error` whose message contains `instance.already_exists`, for a running or a completed instance and from either agent, with no tracking row left behind._
- _`schedule()` fired after a hard kill and restart, including when it came due while the server was down._
- _`SweepAgent` keeps its name only because the worker bundle is not minified._
- _Not asked: `cf_agents_workflows.status` stays `queued` without `step.reportComplete()`._
- _On Windows, stopping the background task left `wrangler`/`workerd` running and still serving. The restart test only counted after the port was confirmed closed._

#### 2026-12-03 03:33

```text
Make edits 1, 2, 3, 5 and 6. For 4: don't rely on
cf_agents_workflows.status; our check rows are the record of truth
(say so in §14). Don't call step.reportComplete() for now.

Add to §14: duplicate-start detection lives in one helper,
isAlreadyExistsError(e), matching "instance.already_exists", with a unit
test in Milestone 1 using the exact message recorded in spike C, so a
change in the SDK's wording fails a test instead of silently breaking.

Then run npm run check and commit on m0-spikes:
"spike C: workflow callback, duplicate ids, schedule after restart,
class names; DESIGN §9/§14/§18 updated". Don't push yet.
```

#### 2026-12-03 03:37

```text
Yes, add the isAlreadyExistsError test to the §19 unit-test table and the
Milestone 1 row. If the formatter re-pads the whole table, that's fine.
Amend it into be99f80 (not pushed yet), then run npm run check.
```

_The formatter re-padded the §18 and §19 tables. Whitespace only; no wording changed._

#### 2026-12-03 03:39

```text
Yes, amend the message to say "DESIGN §9/§14/§18/§19 updated".
Then create PROMPTS.md:

Create PROMPTS.md from prompts/raw-log.md. Intro line: Claude (claude.ai)
for research and design, Claude Code in VS Code (Opus 5.5) for
implementation. Sections: "Phase 0: Research and design" (leave a
placeholder, I'll fill it), then "Milestone 0" with my prompts in order,
verbatim. Note the gap at the start: the first session's prompts weren't
logged because VS Code was opened on the parent folder; I'll paste
those. After key prompts, draft one-line italic notes on what happened
(wrong template, audit triage, AI SDK 7 conflict, duplicated-token bug
and createAI, the formatter changing DESIGN.md meaning, spike findings).
```

_Final spike C commit: `d3116b0`._

_PROMPTS.md drafted; session 1 and the notes marked TODO were left for the next prompt._

#### 2026-12-03 03:45

```text
Fill the PROMPTS.md TODOs with the text below, keep the formatting style
you used, drop the "hello" prompt, remove </pasted_content id> tags from everywhere then commit PROMPTS.md and
prompts/raw-log.md as "docs: prompt history through Milestone 0" on
m0-spikes. Don't push.

Session 1 prompts (unlogged; VS Code was opened on the parent folder, so
.claude/settings.json wasn't loaded). Reconstructed from saved transcripts,
in order:
1. The scaffold prompt (from my build guide): scaffold from Cloudflare's
   agents-starter without overwriting docs/, CLAUDE.md, .claude/, LICENSE
   or README.md; rename the agent to SweepAgent; add the Workers AI binding;
   .dev.vars in .gitignore; plan first.
2. "I created the .claude folder"
3. "where is the gitignore file? create it"
4. "need to specifically use llama-3.3"
5. "Fixes before committing: rename the worker to cf-ai-hostbusters in
   wrangler.jsonc; add .gitattributes with "* text=auto eol=lf"; then tell
   me which npm audit findings affect code deployed to Cloudflare versus
   local dev tooling only. Don't change dependency versions yet. Don't
   format until I say."
6. The "Go ahead, in this order" prompt: non-breaking fixes for zod,
   fast-uri, nanoid; upgrade agents to latest with @cloudflare/ai-chat;
   remove MCP; re-run checks and audit; give me the dev command.
7. Chose "Move to AI SDK 7", then: "Go with AI SDK 7. Before changing code,
   check whether workers-ai-provider 4.0.1 fixes the duplicated streaming
   token bug reported against 4.0.0 (cloudflare/ai issue 663)..."
8. The decisions prompt: replace workers-ai-provider with createAI; record
   findings in DESIGN §9/§10/§14/§15; read the two CI workflows; upgrade
   oxfmt then format; report worker size against the Free limit.

Notes for the TODOs:
- Wrong template: create-cloudflare with --template cloudflare/agents-starter
  silently produced a Hello World worker twice on Windows. Claude caught it
  by inspecting package.json, then cloned the starter directly (commit
  4ea6a72) and confirmed nothing of mine was overwritten.
- Audit triage: I asked for deployed vs dev-only findings instead of
  running audit fix. Claude built the app and searched the bundles: none of
  the 4 critical findings reached the worker or browser bundle.
- AI SDK 7 conflict: every agents release from 0.25 needs AI SDK 7's
  provider package, which the changelog didn't make clear. Claude proved it
  by test-resolving both version sets in empty folders. I chose AI SDK 7 so
  the spikes run on the stack we ship.
- Duplicated tokens: PR #663 showed workers-ai-provider duplicates tokens
  with Llama 3.3 on our exact setup, the fix was never merged, and the
  package is deprecated. Switched to createAI; spike B confirmed it streams
  cleanly.
- Formatter changing meaning: oxfmt reformatted the finding shape in
  DESIGN §13 as TypeScript, turning it into a comma expression. Claude
  caught it with a text-only diff, restored it, and marked the block as
  text so the formatter skips it.
- Accepted advisories: after fixes, what remains is ws via
  wrangler/miniflare/vite-plugin (dev server only; the only fix is a
  breaking downgrade) and low-severity katex/mermaid/streamdown (installed,
  not bundled). Nothing remaining is in deployed code.
```

_Session 1 filled in from saved transcripts; "hello" dropped; paste tags removed from `prompts/raw-log.md`._

## Milestone 1

### Session 4 (session 01797a65)

#### 2026-12-03 04:36

```text
Read .claude/CLAUDE.md and docs/DESIGN.md sections 6, 7 and 19. Milestone 1,
step 1.

First, add Vitest for pure unit tests of src/core/ (Node environment; no
Workers pool, since src/core has no Cloudflare APIs). Add an npm test
script and run it in the sanity-check CI workflow.

Then implement classify() from DESIGN §6 as a pure function in
src/core/classify.ts. Write the tests first in tests/classify.test.ts:
one case per row of the §6 table, plus the 7-day boundary for unknown
customers (6 days 23 h, exactly 7 days, 8 days). Show me the tests failing,
then passing.
Plan first.
```

_The plan raised two design points: a pure `classify()` needs `now` to measure seven days, and §6 doesn't say what an unknown customer with routing `no` but no `not_routing_since` should be._

#### 2026-12-03 04:50

```text
Approved, including vitest@^5.1.2.
1. Add `now` (epoch ms) to classify(); update the §13 line in DESIGN.md in
   this change. Storage format is a separate decision; convert at the edge.
2. Unknown + "no" + null notRoutingSince returns "watching" (fail-safe:
   never releasable on inconsistent data). Add the test and one sentence to
   §6, plus a note in §14 that recordCheck sets not_routing_since when it's
   missing, so the next check repairs it.
Go ahead. After step 3, review the diff against DESIGN §16 before I commit.
```

_Windows drive-letter casing: Vitest failed to load in the VS Code terminal (`c:\` lowercase vs `C:/`); it runs from `C:\…`, and CI on Linux is unaffected._

_Red then green: 15 tests failed against a throwing stub, then passed. The §16 review found that an unchecked status string from storage would make `classify()` return `undefined`._

#### 2026-12-03 05:06

```text
Add an assertNever-style default to classify() that throws on an
unexpected value, plus a test passing a bad status (cast) that expects a
throw. Note in DESIGN §13 that stored statuses are parsed with a Zod enum
at the edge (Milestone 2). Run npm test and npm run check, then commit:
"M1: Vitest setup; classify() with tests".
```

_Claude pointed out the guard covered only the status: a bad `routesToUs` on a churned customer still came out `abandoned`, a releasable class._

#### 2026-12-03 05:13

```text
Yes: make classify() throw on an unexpected routesToUs value, with a test
for a churned customer plus a bad routesToUs (the releasable case). Amend
it into 4f9e656 (not pushed). Run npm test and npm run check.
```

#### 2026-12-03 05:15

```text
Quick check, no commit: temporarily remove the assertRoutesToUs() call,
run only the new test and show it failing, then restore the call and show
all 17 passing. Confirm git diff is empty afterwards.
```

_First mutation check: without the guard the new test failed (no throw); restored, `git diff` empty._

#### 2026-12-03 05:29

```text
Milestone 1, step 2: routesToUs() from DESIGN §12 ("Deriving
routes_to_us"), as a pure function in src/core/routes.ts. Inputs: parsed
evidence (CNAME chain, A/AAAA, Cloudflare status, probe result,
saas_target, apex_ips, Cloudflare IP ranges). Tests first, covering the
precedence order (probe beats status beats CNAME, and so on), each "no"
case, apex_ips "yes", and the cannot_tell case. Build evidence for at
least the CNAME-chain, A-only, NXDOMAIN and Cloudflare cases from the
spike A fixtures in tests/fixtures/doh/. Keep any DoH-to-evidence parsing
to a minimal test helper; the real DNS client is Milestone 2. Plan first.
```

_The plan found two gaps in §12: whether "addresses" means all or any of them, and a name with no CNAME, A or AAAA records._

#### 2026-12-03, between 05:29 and 05:41 (missing from `raw-log.md`; recovered from the session transcript)

```text
Approved, with these decisions:
1. Mixed addresses: as you recommend. "no" only if every address is outside
   both lists; "yes" if any address is in apex_ips; else cannot_tell.
2. No CNAME, no A, no AAAA: "no", as an explicit rule, not a vacuous
   "every address is elsewhere".
3. Change the order: an address in apex_ips gives "yes" before the
   "CNAME chain ends elsewhere" rule. Addresses show where traffic actually
   lands. Flip that test's expectation, and use a realistic setup rather
   than the Akamai IP.
4. ip.ts: reject leading-zero IPv4 octets (ambiguous octal; one of the
   ip-address advisories in the M0 audit) and treat IPv4-mapped IPv6
   (::ffff:a.b.c.d) as the IPv4 address. Add tests for both.
Update DESIGN §12 for 1 to 3. Tests first, as in step 1.
```

_Reordered precedence: apex IPs now come before "CNAME ends elsewhere", since a customer can CNAME to their own name that lands on our apex IP._

_While implementing, Claude found and fixed an IPv6 parser bug that accepted `1.2.3.4::`. One red-phase test passed for the wrong reason (the stub's throw satisfied `toThrow`)._

#### 2026-12-03 05:41

```text
No-commit check: (a) temporarily swap the probe and Cloudflare-status
rules; (b) separately, move the apex_ips rule back after "CNAME ends
elsewhere". For each, run tests/routes.test.ts, show which tests fail,
then restore. Confirm git diff matches the current working tree
afterwards. Then review the diff against DESIGN §16 and commit:
"M1: routesToUs() and strict IP/CIDR parsing, with tests".
```

_Each swap broke exactly one test; both restores verified by file and diff hashes. The review flagged that one bad `apex_ips` or range entry makes every check throw, which became a Milestone 2 validation item._

#### 2026-12-03 05:47

```text
Before step 3: add to DESIGN §19 under Milestone 2: "Validate apex_ips
with parseCidr when settings are saved, and validate the Cloudflare ranges
list when fetched or bundled. A bad entry makes routesToUs throw, which
fails every check." Amend into fb67182.

Then Milestone 1, step 3: transition() from DESIGN §7 in
src/core/transition.ts. Encode the transition table as data, not
if-statements. Compare-and-set on (generation, state, version), bump
version, return the event row to write in the same transaction. Pure: no
SQL here, just the decision and the event. Tests first: every allowed pair
in §7, a sample of rejected pairs (including drifted→approved and
released→anything), stale version, old generation, wrong actor, and that
the model actor can only create unknown rows. Plan first.
```

_The plan found five gaps in §7: `unknown` could never be classified, `approved` → `watching` was missing, reconcile's `gone-upstream` release wasn't in the table, nothing recorded the cancel target, and same-class re-checks were undefined._

#### 2026-12-03 05:58

```text
Approved. Gaps:
1. Yes: unknown and the six classes are sources for system class changes.
2. Yes: approved → healthy/watching/drifted by system. Also: if a re-check
   during grace gives a different releasable class (e.g. abandoned →
   captive), stay approved as a noop and keep the existing release_after.
   Add a test for this.
3. Add now: any state except released → released, system only, reason
   must be "gone-upstream". Test that other reasons are rejected.
4. Add approved_from to hostnames (§10); set on approval, cleared on leaving
   approved; cancel must target exactly approved_from.
5. Same class → ok with noop: true, no version bump, no event, but
   generation and version still compared.
Update DESIGN §7 and §10 for all five. Tests first. After green, do the
mutation check: remove one allowed rule (approved → releasing) and widen
one (let the user actor do drifted → approved); show which tests fail
each time, then restore.
```

_Conflict in decision 4: clearing the approval fields on `approved` → `releasing` would leave a failed release with no cancel target and no `release_after`. Claude kept them through `releasing` and flagged it._

_Every (from, to, actor) combination tested (528). Removing `approved` → `releasing` failed 3 tests; letting the user do `drifted` → `approved` failed 2. One `checkId` test passed vacuously with the rule removed._

_Found a new gap: §11 says `PUT /settings` resets hostnames to `unknown`, but no §7 row allowed it._

#### 2026-12-03 06:06

```text
approve all 4

Milestone 1, step 4: hostname normalization from DESIGN §12 in
src/core/hostname.ts, and isAlreadyExistsError() from §14 in
src/core/errors.ts. Tests first. For normalization: lowercase, trailing
dot, punycode (UTS #46), 253 and 63 limits, label rules, at least two
labels, and refusals (IP literals, wildcards, reserved suffixes, bare
public suffixes; say how you'll detect public suffixes without a large
dependency). For isAlreadyExistsError: the exact spike C message, other
errors, non-Error values. Plan first.
```

_Probing the WHATWG `URL` parser showed it accepts ports, userinfo and IPv4 shorthand (`0x7f.1` → `127.0.0.1`) and silently drops a zero-width space, so the plan added checks before and after it._

#### 2026-12-03 06:12

```text
Approved: option (a), ICANN section, and you may run the one-time
download. Commit the generated file with the PSL version, date and
MPL-2.0 notice. Refuse zero-width, bidi and control characters.
Also refuse the .onion and .arpa suffixes (update §12). Add to §19,
Milestone 6: re-run a few normalization cases in the Workers runtime,
since unit tests exercise Node's URL parser.
Tests first. After green: review against §16 and commit:
"M1: hostname normalization with vendored PSL; isAlreadyExistsError".
```

```text
Milestone 1: core logic, fully unit tested (no I/O).
- classify(): §6 table; throws on unexpected inputs.
- routesToUs(): §12 precedence; apex IPs checked before "CNAME ends
  elsewhere"; strict IPv4/IPv6 CIDR parsing.
- transition(): §7 as a data table; every (from, to, actor) combination
  tested; approved_from enforces cancel targets.
- Hostname normalization with the ICANN PSL; isAlreadyExistsError.
Mutation checks confirmed the safety rules are covered by tests.
```

_The second block is a draft milestone summary, pasted with the prompt._

_Formatter hiding characters: oxfmt turned `\u` escapes into literal invisible characters, in a regex and in the test inputs. Replaced with code-point tables; a scan of all sources found none left._

_A byte-order mark from an earlier PowerShell write was found at the start of `tests/ip.test.ts` (already committed) and removed._

_Step 3 was still uncommitted, so only step 4's DESIGN hunks were staged for this commit._

#### 2026-12-03 06:21

```text
1. Check whether transition() has the "settings-changed" row (class
   states, watching, approved → unknown; user only; clears approval
   fields; kept/releasing/released excluded) and §11's 409 while any row
   is releasing. If not, add them with tests now.
2. Commit step 3: "M1: transition() as a data table, with exhaustive
   tests".
3. Add to DESIGN §12: a CNAME target that normalizeName refuses counts as
   "elsewhere" in routing, like an unparseable address. Add to §20 or a
   README "Known limitations" note: names using ZWJ/ZWNJ (some Persian and
   Indic IDNs) are refused. Commit as "docs: routing of refused names;
   known IDN limitation".
4. Add a Milestone 1 section to PROMPTS.md from prompts/raw-log.md with
   draft notes; I'll edit them. Don't commit it yet.
```

_Neither existed. Added the `settings-changed` row and a `settingsChangeAllowed` guard, tests first (12 red, then green). The §11 row was shortened so the formatter wouldn't re-pad the whole table._
