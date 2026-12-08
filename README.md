# cf_ai_hostbusters

**HostBusters finds the custom hostnames a SaaS provider's customers have abandoned, shows the evidence, and releases them only after a person approves.** Code classifies and decides; a Llama 3.3 chat agent explains.

**Live:** https://cf-ai-hostbusters.ananyajha.workers.dev (click **Load sample data**)

![Demo: load the sample, a drifted row with no Approve, approving an abandoned row, the demo grace period (sped up), the simulated release with its timeline, and a chat question answered from the stored evidence](docs/demo/hostbusters.gif)

**Video (65 s, grace period sped up 8×):** [`docs/demo/hostbusters-demo.mp4`](docs/demo/hostbusters-demo.mp4)

Full design, with every decision and its reason: [`docs/DESIGN.md`](docs/DESIGN.md).

## The problem

- **A leftover custom hostname wins** over the DNS records in the domain owner's own Cloudflare zone ([hostname priority](https://developers.cloudflare.com/ssl/reference/certificate-and-hostname-priority/)).
- **Cleanup is automatic only if the domain is on Cloudflare** and repointed (`Moved`, deleted after 7 days); for other domains nothing is automatic ([remove custom hostnames](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/remove-custom-hostnames/), [validation status](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/validation-status/)).
- **Only the provider can remove it,** and the docs don't say how to find them; owners who left a site builder still see its page ([forum](https://community.cloudflare.com/tag/sslforsaas)). HostBusters reconciles the provider's records with DNS.

## How it works

```mermaid
flowchart LR
  U["Browser<br/>table, drawer, chat<br/>strict CSP"] -->|"REST /api/v1 (If-Match)"| W
  U -->|"WebSocket /agents (chat)"| W
  W["Worker edge<br/>signed cookie, Origin check,<br/>body caps, per-IP API limit"] --> A
  A["SweepAgent (AIChatAgent)<br/>Durable Object, one per visitor<br/>SQLite: hostnames, checks, events, sweeps, chat<br/>schedule(): grace timers, reconcile, daily sweep"]
  A -->|"runWorkflow"| CW["CheckWorkflow<br/>collect DNS evidence"]
  A -->|"runWorkflow when grace ends"| RW["ReleaseWorkflow<br/>prepare, final check,<br/>release, verify"]
  CW -->|"recordCheck (RPC)"| A
  RW -->|"record, release, verify (RPC)"| A
  CW --> D["DNS over HTTPS<br/>cloudflare-dns.com, no-store"]
  RW --> D
  A --> AD["Inventory adapter<br/>manual: simulated"]
  A -->|"streamText + chat tools"| L["Workers AI<br/>Llama 3.3 70B"]
  A -->|"charge neurons"| B["NeuronBudget<br/>Durable Object"]
```

- Workflows only collect evidence. The agent classifies and changes state in SQLite transactions, and calls the adapter.
- Chat tools read rows, import hostnames and start sweeps; none approves, releases, cancels, keeps or edits.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> unknown: imported
  unknown --> healthy: check
  unknown --> drifted: check
  unknown --> watching: check
  watching --> suspect: 7 days not routing
  unknown --> abandoned: churned, not routing
  unknown --> captive: churned, still routing
  abandoned --> approved: approve
  captive --> approved: approve
  suspect --> approved: approve
  approved --> abandoned: cancel or 5 failures
  approved --> drifted: not releasable
  approved --> releasing: grace over, final check OK
  releasing --> released: released, verified
  releasing --> approved: adapter failed
  abandoned --> kept: Keep for 1 to 365 days
  kept --> unknown: review date
  released --> [*]
```

Every check re-runs `classify`, so rows move between classes. Cancel and the failure cap return a row to the class it was approved from; a failed check in grace goes to its new class (`healthy`, `watching` or `drifted`). Keep works from any state except `releasing` and `released`. Not drawn: a settings change resets classes and `approved` to `unknown`, and a hostname gone from the inventory becomes `released`. Table: DESIGN §7.

| Customer | Routes to us        | Class       | Releasable       |
| -------- | ------------------- | ----------- | ---------------- |
| active   | yes, or cannot tell | `healthy`   | no               |
| active   | no                  | `drifted`   | **never**        |
| churned  | yes                 | `captive`   | yes, 1-day grace |
| churned  | no, or cannot tell  | `abandoned` | yes, 7-day grace |
| unknown  | no, 7 days or more  | `suspect`   | yes, 7-day grace |
| unknown  | no, under 7 days    | `watching`  | no, re-checked   |
| unknown  | yes, or cannot tell | `healthy`   | no               |

Demo mode shortens every grace period to 60 seconds. Each class cites its decisive finding (`NXDOMAIN`, `ADDRESS_ELSEWHERE`, …).

## Safety guarantees

- **A fresh, uncached DNS check** (`no-store`) runs right before every release; if the row is no longer releasable, the release is cancelled.
- **A `drifted` hostname is never released:** `classify` never makes an active customer releasable, and the transition table refuses it.
- **`If-Match` on every decision and edit** (approve, cancel, keep, PATCH, settings, acknowledge): a stale view gets 412.
- **Idempotent release:** one workflow instance per row generation, every step safe to run twice, and `already_gone` counts as success.
- **Circuit breaker:** if 5 or more rows and at least 30% of a sweep stop routing at once, the sweep halts and approvals and releases pause until acknowledged.
- **The model decides nothing:** no chat tool approves, releases, cancels, keeps or edits; only `classify()` assigns a class and only `transition()` changes state.

## Assignment requirements

| Requirement             | Where it is met                                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| LLM                     | Llama 3.3 70B on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`), function calling, via `createAI`    |
| Workflow / coordination | `CheckWorkflow` and `ReleaseWorkflow`, started by the agent, which also runs sweeps, timers and reconcile     |
| User input via chat     | React chat over WebSocket (`useAgentChat`) to an `AIChatAgent` Durable Object, one per visitor                |
| Memory or state         | Durable Object SQLite: hostnames, every check's evidence, sweeps, an audit event for every state change, chat |

## Results

| Measure                                               | Result                        |
| ----------------------------------------------------- | ----------------------------- |
| Unit / integration tests (`npm test`, workerd, no AI) | 1,749 / 215 passing           |
| Browser suite against the live app (chat skipped)     | 8 of 8 (2026-12-06)           |
| Tool calls on no-tool prompts                         | 0 in 9                        |
| Row questions answered with the decisive finding      | 14 of 14                      |
| "List hostnames" answers that list the rows           | 2 of 6                        |
| Chat cost per turn (estimated): typical / worst case  | about 130 / about 730 neurons |

Details: [`docs/EVALUATION.md`](docs/EVALUATION.md), [`spikes/README.md`](spikes/README.md), DESIGN §19.

## Run locally

```sh
npm install
# .dev.vars (git-ignored): COOKIE_SECRET=<at least 32 characters>, see docs/RUNBOOK.md
npx wrangler login     # Node 24; the AI binding is remote, so chat uses your Workers AI quota
npm run dev            # http://localhost:5173
npm test               # unit + workerd integration tests
npm run check          # format, lint, types
npm run test:e2e       # HB_E2E_SKIP_CHAT=1 skips chat; HB_E2E_BASE_URL targets a deployed app
npm run demo:record    # HB_DEMO_SKIP_CHAT=1 skips chat
npx wrangler secret put COOKIE_SECRET && npm run deploy
```

Calling the API from a shell: DESIGN §11.

## Limitations and Next

- **Releases are simulated:** only the `manual` adapter exists. The `cloudflare` adapter and routing probe are Milestone 5.
- **Public DNS only:** a customer proxied through their own Cloudflare zone hides the CNAME, so some rows are "cannot tell".
- **Sample data is illustrative:** real public sites, made-up customer statuses.
- **Workers Free plan:** chat stops at 8,000 neurons a day (`CHAT_DAILY_NEURON_BUDGET`); the rest keeps working.
- **Not yet verified:** Workers AI token usage reporting, the 10 ms CPU limit, the Rate Limiting binding on the Free plan.
- **Next:** `propose_release` (an approval card in chat), a 6-hour re-check during grace, the remaining eval scenarios.

Scaffolded from Cloudflare's [agents-starter](https://github.com/cloudflare/agents-starter) (chat UI, `AIChatAgent` wiring, Vite setup). Built with Claude Code; prompts in [`PROMPTS.md`](PROMPTS.md). MIT.
