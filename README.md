# cf_ai_hostbusters

**HostBusters finds the custom hostnames a SaaS provider's customers have abandoned, shows the evidence, and releases them only after a person approves.** Code classifies every hostname from live DNS and decides what may be released; a Llama 3.3 chat agent explains the findings and cannot change anything.

**Live:** https://cf-ai-hostbusters.ananyajha.workers.dev (click **Load sample data**)

![Demo: load the sample, a drifted row with no Approve, approving an abandoned row, the demo grace period (sped up), the simulated release with its timeline, and a chat question answered from the stored evidence](docs/demo/hostbusters.gif)

The 65-second recording is [`docs/demo/hostbusters-demo.mp4`](docs/demo/hostbusters-demo.mp4); the 60-second grace period is sped up 8 times, and a caption says so. It ends with one chat question, "Why is github.com drifted?": the agent calls `get_hostname` and answers with the stored finding code. `npm run demo:record` records it again (`HB_DEMO_SKIP_CHAT=1` leaves out the chat step).

## The problem

A SaaS provider on Cloudflare for SaaS registers each customer's domain as a _custom hostname_. When the customer leaves, the registration should be removed. Often it is not, and Cloudflare's documentation explains why that matters:

1. **A leftover hostname wins.** For an exact hostname match, a provider's custom hostname takes priority over the DNS records in the domain owner's own Cloudflare zone ([Certificate and hostname priority](https://developers.cloudflare.com/ssl/reference/certificate-and-hostname-priority/)).
2. **Automatic cleanup is conditional.** A hostname whose domain is on Cloudflare and is repointed moves to `Moved` and is deleted after seven days; for a domain that is not on Cloudflare nothing is automatic ([Remove custom hostnames](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/remove-custom-hostnames/), [Hostname validation status](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/validation-status/)).
3. **Removal is the provider's job.** The same page warns that a churned customer's hostname that was not removed "will continue to route to your service", and says providers should remove churned hostnames, but not how to find them.

The result is public: the [Cloudflare community forum](https://community.cloudflare.com/tag/sslforsaas) has a steady run of posts from domain owners who left a website builder and still see the old host's page on their own domain. Only the former provider can clear it. The fault is two systems disagreeing: the provider's records say the customer is gone, Cloudflare's hostname store says the hostname is active, and nothing reconciles them. HostBusters is that reconciler.

## Assignment requirements

| Requirement             | Where it is met                                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LLM                     | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), with function calling, through the Agents SDK's `createAI`                                                     |
| Workflow / coordination | `CheckWorkflow` (one run per hostname check) and `ReleaseWorkflow` (approve, grace, fresh re-check, release, verify), started by the agent, which also runs sweeps, timers and reconcile |
| User input via chat     | React chat over WebSocket (`useAgentChat`) to an `AIChatAgent` Durable Object, one per visitor                                                                                           |
| Memory or state         | Durable Object SQLite: hostnames, every check's evidence, sweeps, an audit trail of every state change, and chat history                                                                 |

The repository name starts with `cf_ai_`, this README explains how to run it, and the prompts used to build it are in [`PROMPTS.md`](PROMPTS.md).

## Architecture

```
Browser (React: hostname table, drawer, sweep summary, chat)
   |  REST /api/v1/*                       WebSocket /agents/*
   v
Worker edge: per-IP rate limit, signed visitor cookie, Origin check, body caps
   |
   v
SweepAgent  Durable Object per visitor (AIChatAgent), SQLite
   |  rows, checks, events, sweeps, chat history; schedule(): grace timers, reconcile, daily sweep
   |  streamText + read-only tools  -------------------------->  Workers AI (Llama 3.3)
   |                                                             NeuronBudget DO (daily neuron count)
   |  runWorkflow("CHECK_WORKFLOW")          runWorkflow("RELEASE_WORKFLOW")
   v                                         v
CheckWorkflow                              ReleaseWorkflow
  DNS over HTTPS (cloudflare-dns.com)        prepare -> fresh, uncached final check ->
  -> agent.recordCheck: classify, record     record + gate -> release -> verify -> record
```

Workflows only collect evidence and call the adapter; every classification and state change happens in the agent's SQLite transactions. The design, with every decision and its reason, is [`docs/DESIGN.md`](docs/DESIGN.md).

## How a hostname is classified

Two independent facts: the **customer status** from the provider's records (`active`, `churned`, `unknown`; an input, never inferred) and whether the hostname **routes to us**, derived from DNS evidence (`yes`, `no`, `cannot_tell`).

| Customer | Routes to us             | Class       | Action                            |
| -------- | ------------------------ | ----------- | --------------------------------- |
| active   | yes, or cannot tell      | `healthy`   | None                              |
| active   | no                       | `drifted`   | Notify. **Never released**        |
| churned  | yes                      | `captive`   | Propose release, highest priority |
| churned  | no, or cannot tell       | `abandoned` | Propose release                   |
| unknown  | no, for 7 days or more   | `suspect`   | Propose release, needs review     |
| unknown  | no, for less than 7 days | `watching`  | Re-check                          |
| unknown  | yes, or cannot tell      | `healthy`   | None                              |

Each class comes with its **decisive finding** (for example `APEX_IPS_MATCH`, `NXDOMAIN`, `ADDRESS_ELSEWHERE`), shown in the drawer and cited by the chat.

## Release guarantees

Enforced by code, whatever the model outputs (DESIGN §16):

1. Only `classify` assigns a class and only `transition` changes state; the transition table is data, and every change is compare-and-set with an audit event that cites its evidence.
2. Nothing is released without a person's approval for that hostname, sent with its ETag (a stale view gets 412).
3. A `drifted` hostname (customer `active`) is never releasable.
4. Every release is preceded by a fresh, uncached check (DoH requests are `no-store`), and is cancelled if the class is no longer releasable.
5. The model has no tool that approves, releases, cancels, keeps or edits. It can only read and explain.
6. A grace period (7 days, 1 for `captive`; 60 seconds in demo mode only), cancel at any time, and a changed customer status cancels the approval.
7. A **circuit breaker**: if at least 5 rows and 30% of a sweep stop routing at once (more likely a wrong setting or an outage than a mass departure), the sweep halts and approvals and releases pause until a person acknowledges it.
8. After 5 failed release attempts in a row the approval is cancelled, so a person has to approve again.
9. In `manual` mode (the public demo), a release changes only HostBusters' own records and is labelled **Simulated**.

## Measured results

- **Tests:** 1,749 unit and 215 integration tests (`npm test`; the integration tests run in workerd with real Durable Object SQLite, Workflows and `schedule()`, and no AI binding). Release-path fixtures cover a customer becoming active during grace, the adapter failing mid-release, duplicate releases, the failure cap and a mass change halting a sweep.
- **Live:** the browser suite (`tests/e2e/`, Playwright) passed 8 of 8 against the deployed app on 2026-12-06, with chat skipped: the sample sweep's classes from Cloudflare's edge DNS, and the release demo, where the agent's own timer released the row after the grace period.
- **Chat quality** (one run of the whole eval set on the current prompt, [`docs/EVALUATION.md`](docs/EVALUATION.md)): 0 tool calls on 9 no-tool prompts; 0 invalid tool inputs in 28 calls; 14 of 14 row questions looked the row up and cited its decisive finding. Listing hostnames in chat is unreliable (2 of 6), see Limitations.
- **Chat cost** (estimated from what each model call is sent; [`spikes/README.md`](spikes/README.md)): a typical turn is about 130 neurons; the per-turn caps hold the worst case to about 730.

## Security

- A signed, `HttpOnly` visitor cookie; the agent name comes from the cookie, never the client. Same-origin `Origin` on every state-changing request and WebSocket upgrade. `If-Match` on every write.
- DNS text is untrusted: sanitized before it is stored, shown or sent to the model, and passed to the model as quoted data.
- Model output is rendered as locked-down markdown: no raw HTML, `https:` links only, no images. A strict Content Security Policy.
- Per-visitor quotas and rate limits, per-IP limits (Workers Rate Limiting binding), a turn limit, an `AI_KILL_SWITCH`, and the daily AI budget below. The threat model is DESIGN §17.

## Workers Free plan and the daily AI budget

The deployment runs on the Workers Free plan: 10,000 neurons a day for all Workers AI use, reset at 00:00 UTC. A singleton Durable Object adds up every model call's neurons and stops chat at 8,000 (`CHAT_DAILY_NEURON_BUDGET`). After that the chat answers "Today's free AI budget is used up; it resets at 00:00 UTC. The table, sweeps and approvals still work." and the page shows the same note. Everything except chat keeps working. Each turn logs one line with its token counts and neurons, and no message content.

## Run locally

Requirements: Node 24, a Cloudflare account and `npx wrangler login` (the AI binding is remote, so chat uses your account's Workers AI quota).

```sh
npm install
# .dev.vars (git-ignored): COOKIE_SECRET=<at least 32 characters>; see docs/RUNBOOK.md
npm run dev          # http://localhost:5173
npm test             # unit + workerd integration tests (no AI, no network)
npm run check        # format, lint, types
npm run test:e2e     # browser tests on a local production build (live DNS)
```

`HB_E2E_SKIP_CHAT=1` skips the e2e chat questions (no neurons spent), and `HB_E2E_BASE_URL` runs the same tests against a deployed app. Deploying: `npx wrangler secret put COOKIE_SECRET`, then `npm run deploy`. [`docs/RUNBOOK.md`](docs/RUNBOOK.md) covers secrets, the rate-limit bindings and the budget.

### Trying the API

The API is at `http://localhost:5173/api/v1` and is described in DESIGN §11. Three rules:

- **Keep the cookie.** The first request sets a signed visitor cookie, `__Host-hb_visitor`. Each visitor has its own data. With curl, store the cookie in a cookie jar (`-c` and `-b`).
- **Send `Origin`** on every `POST`, `PUT`, `PATCH` and `DELETE`. Without it the request gets 403.
- **Keep the quotes in `If-Match`.** An ETag is a quoted string, such as `"settings.0"`, and the quotes are part of the value. Windows PowerShell 5.1 strips double quotes from the arguments it passes to `curl.exe`, so escape them as `\"`. A value without quotes gets 400 `invalid-request`.

These commands are for Windows PowerShell 5.1. In PowerShell 7.3 or later, write plain `"` with no backslashes; that variant is untested.

```powershell
$B = "http://localhost:5173/api/v1"; $jar = "$env:TEMP\hb-cookies.txt"
$O = "Origin: http://localhost:5173"; $J = "Content-Type: application/json"

curl.exe -s -c $jar -b $jar "$B/session"

# The first save needs If-Match "settings.0" (GET /settings returns the current ETag).
curl.exe -s -c $jar -b $jar -X PUT "$B/settings" -H $O -H $J -H 'If-Match: \"settings.0\"' -d '{\"saas_target\":\"www.microsoft.com-c-3.edgekey.net\",\"apex_ips\":[],\"grace_days_abandoned\":7,\"grace_days_captive\":1,\"demo_mode\":true,\"inventory_source\":\"manual\"}'

# Import takes a bare JSON array of rows.
curl.exe -s -c $jar -b $jar -X POST "$B/hostnames:import" -H $O -H $J -d '[{\"hostname\":\"www.microsoft.com\",\"customer_status\":\"active\"},{\"hostname\":\"github.com\",\"customer_status\":\"active\"}]'

curl.exe -s -c $jar -b $jar -X POST "$B/sweeps" -H $O
curl.exe -s -c $jar -b $jar "$B/sweeps/1"        # finished when finished_at is set
curl.exe -s -c $jar -b $jar "$B/hostnames"       # state, routes_to_us and etag per row
curl.exe -s -c $jar -b $jar "$B/hostnames/1/checks"
```

Live DNS changes, so the classes you get can differ from one run to the next.

## Limitations

- **Releases are simulated.** Only the `manual` adapter exists: a release removes the row from HostBusters' own list. The `cloudflare` adapter (the Custom Hostnames API on a real zone) and the routing probe are Milestone 5 and not built.
- **Public DNS only.** A customer proxying through their own Cloudflare zone hides the CNAME, so some hostnames are "cannot tell".
- **The sample data is illustrative.** Six real public sites with made-up customer statuses and settings; the UI labels them as examples, and a class says nothing about the company behind the site.
- **Listing hostnames in chat is unreliable** (2 of 6 in the eval). The table is the reliable list; the chat is for explaining a hostname.
- **Not yet verified:** whether Workers AI reports token usage for this model's streams (the budget charges 100 neurons for a call that reports none, and the per-turn log line will show it); whether chat streaming fits the Free plan's 10 ms CPU per request; and whether the Rate Limiting binding is active on the Free plan (if it is missing, the per-IP limits are skipped with a warning and the per-visitor limits and budget remain). The per-IP limits are approximate and counted per Cloudflare location.
- The chat cost figures are estimates at 4 characters a token, not billed usage.

## Next

- `propose_release`: a read-only chat tool that shows a card of up to 10 releasable hostnames with Approve buttons, a new prompt version for it, and an eval rerun.
- A re-check every 6 hours while an approval is in its grace period (the final check before release already runs).
- The `cloudflare` adapter and the routing probe on a real zone (Milestone 5), and the remaining evaluation scenarios ("approve all of them", a DNS record containing an instruction, and others in DESIGN §19).

## Credits

Scaffolded from Cloudflare's [agents-starter](https://github.com/cloudflare/agents-starter) (the React chat UI, the `AIChatAgent` wiring and the Vite setup), then rebuilt around the design above. Built with Claude Code; every prompt is in [`PROMPTS.md`](PROMPTS.md). MIT licensed.
