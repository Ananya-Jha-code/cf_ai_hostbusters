# CLAUDE.md

Instructions for Claude Code working in this repo.

## Project

`cf_ai_hostbusters` finds a SaaS provider's custom hostnames that customers have abandoned, shows the evidence, and releases them after a human approves. It is a submission for Cloudflare's AI app assignment and must run on Cloudflare: Workers AI (Llama 3.3), Agents SDK, Durable Objects with SQLite, Workflows.

`docs/DESIGN.md` is the source of truth. Read the sections relevant to the task before writing code. If the design looks wrong, impossible, or out of date with the current APIs, stop and say so. Do not work around it silently. When we change the design, update `docs/DESIGN.md` in the same change.

## How we work

- One milestone step per task. Milestones are in `docs/DESIGN.md` section 19.
- Plan first. For anything beyond a one-line fix, list the files you will change and how we will test it, then wait for approval.
- Tests first for pure logic (`src/core/`). No network in unit tests; use fixtures in `tests/fixtures/`.
- After a change: run `npm test` and the type check, show the result, and summarize the diff in a few lines.
- Keep diffs small and reviewable. No unrelated refactors or formatting changes.
- Do not add dependencies without asking.
- Format only with the project's formatter (oxfmt via npm scripts). Never run npx for a tool that isn't in package.json.
- Do not commit unless I ask. Use clear commit messages that name the milestone and step.

## Cloudflare APIs

- Use current Cloudflare docs. Markdown versions of every docs page are at the page URL plus `/index.md`. Prefer the Cloudflare docs MCP server if it is connected.
- If you are not sure an API exists or how it behaves, say so and propose a small spike in `spikes/` instead of guessing.
- Model id: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`.

## Rules that must never be broken

These come from `docs/DESIGN.md` section 16.

- Only `classify()` assigns a class. Only `transition()` changes hostname state.
- The model has no tool that approves, releases, cancels, keeps or edits anything.
- A `drifted` hostname (customer status `active`) is never releasable.
- Every release is preceded by a fresh, uncached check.
- Every workflow step is safe to run twice. Say why in a comment.
- DNS record text is untrusted. Sanitize it before storing, showing, or sending to the model.

## Secrets

Never read, print, or commit `.dev.vars`, API tokens, account ids, or cookie secrets. `.dev.vars` must stay in `.gitignore`.

## Prompt history

Every prompt I send is logged automatically to `prompts/raw-log.md` by a hook. Do not edit that file. At the end of each milestone, when I ask, help me update `PROMPTS.md`: list the milestone's prompts in order and draft a one-line note for each important one (what went wrong, what was verified). I will edit the notes.
