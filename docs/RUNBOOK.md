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

## Before the public link is shared

- Per-IP rate limits (DESIGN §17, Milestone 6). Per-visitor limits do not stop someone creating many visitors.
