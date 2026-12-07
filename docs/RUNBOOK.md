# HostBusters: Runbook

How to run, deploy and operate HostBusters. `docs/DESIGN.md` explains why it works the way it does; this file covers what to do.

## Secrets

### `COOKIE_SECRET` (required)

Signs the visitor cookie (DESIGN §9, §11). It must be at least 32 characters.

**If it is missing or too short, every API and agent request returns 500 `server-misconfigured`**, and no cookie is issued. The Worker fails closed: it never issues an unsigned cookie. Static pages still load, so the app looks up but nothing works.

Before the first deploy:

```sh
# Generate a value locally and paste it at the prompt. Do not commit it or put it in a file in the repo.
openssl rand -base64 48
npx wrangler secret put COOKIE_SECRET
```

For local development (`npm run dev`), put it in `.dev.vars`, which is in `.gitignore`:

```sh
COOKIE_SECRET=<at least 32 characters>
```

Tests never read `.dev.vars`. The Workers test config (`vitest.workers.config.ts`) declares a fixed test value.

**Rotating it** logs every visitor out: their cookie no longer verifies, so each gets a 401, the edge clears the cookie, and the next page load starts a new visitor with no rows. The old visitors' data stays in their Durable Objects but is no longer reachable. There is no dual-key rotation yet.

## Rate limiting bindings

`wrangler.jsonc` declares two Workers Rate Limiting bindings (DESIGN §17): `API_RATE_LIMITER` (namespace `1001`, 120 requests per 60 s per IP on `/api/*`) and `CHAT_RATE_LIMITER` (namespace `1002`, 10 chat turns per 60 s per IP). A `namespace_id` must be unique in the Cloudflare account; if the account already uses `1001` or `1002` for something else, change both here and in `vitest.workers.config.ts`. The binding may not exist on the Workers Free plan. If a binding is missing at runtime, its per-IP limit is off: requests and chat turns are served, limited by the per-visitor limits and the daily AI budget, and the Worker logs `API_RATE_LIMITER is missing: per-IP limits are off ...` (or `CHAT_RATE_LIMITER`) once per isolate. If a deploy refuses the `ratelimits` block itself, remove it from `wrangler.jsonc` and deploy again; the app runs the same way. Rate limiting bindings need Wrangler 4.36.0 or later (the project pins `^4.168.0`). They do not show in the dashboard; refusals are visible in Workers Logs as 429 responses.

## The daily AI budget

The Workers Free plan allows 10,000 neurons a day for all Workers AI use, reset at 00:00 UTC. Chat stops itself at `CHAT_DAILY_NEURON_BUDGET` (a var in `wrangler.jsonc`, default 8,000; a whole number from 0 to 10,000, anything else means 8,000), counted by the `NeuronBudget` Durable Object (migration tag `v2`). Over it, chat answers with a fixed note and the table, sweeps and approvals keep working; the count starts again at 00:00 UTC. Set it to `0` to stop chat without turning on `AI_KILL_SWITCH`. Other Workers AI use on the same account (for example the eval script or e2e chat runs) is not counted by the deployed budget; keep it within the 2,000 of headroom or run it after the deployment's chat has quieted down.

## Before the public link is shared

- Per-IP rate limits: built (see above).
