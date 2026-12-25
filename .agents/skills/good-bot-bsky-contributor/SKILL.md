---
name: good-bot-bsky-contributor
description: Change, test or troubleshoot the good_bot_bsky repository, including its Cloudflare Worker, MCP connections, Bluesky login and polling, and Angular owner UI.
---

# Contribute to good_bot_bsky

[Contributing](../../../CONTRIBUTING.md) links to project conventions and
design decisions. These troubleshooting notes are available when useful.

## Trace the boundary first

- For missing tools, compare the endpoint's anonymous and authenticated
  `tools/list` results in `worker/test/mcp.spec.ts`. Follow discovery and
  dispatch in `worker/src/mcp/routes.ts`, then OAuth audience checks in
  `worker/src/mcp/oauth.ts`. Token refresh alone proves no tool ran. Check
  the audit action, target and outcome. Keep discovery free of account data.
- Look reads live via `worker/src/mcp/look.ts`. Secretary works on locally
  collected items. Courier handles direct delivery to approved contacts.
  Keep roles per grant. /mcp/look advertises all tools. Check allowed_tools
  and enforce roles at dispatch even after token refresh or demotion.
  Preserve fixed legacy audiences. Test wrong audiences, cross-account refs and denied
  requests before adding a capability. Never use a real recipient for tests.
- For stale health, compare the per-account notification and conversation
  cursors with the poll audit. Trace `worker/src/cron/prep.ts` through the
  request budget and page commit. Reproduce with synthetic responses.
  Keep tokens, bodies and upstream error text out of diagnostics.
- For local sign-in, distinguish the Angular build's Worker origin from
  the browser's owner origin and the MCP callback. Check the local proxy,
  session and owner configuration separately. Never ask for a secret value.

- For anything Bluesky says, start at `worker/src/bsky/`. `scopes.ts` lists every
  method the bot may call, `oauth.ts` logs in and refreshes, `read.ts` maps the
  tools' paths to XRPC methods and `rows.ts` converts the answers. A new method
  needs its scope added first, and every account must then reconnect.
- For a session that dies, check `bsky_sessions.lease` and the refresh path.
  Refresh tokens work once, so two refreshes at once end the session.

## Verify the change

Use `make help` and the repository Make targets from the root. Keep fixtures
multi-account. Test Bluesky behaviour
against `worker/test/fake-bluesky.ts`, which checks proofs, nonces and scopes. For MCP changes, check the actual wire
response, including public discovery, authorization failures and output size.
Review intentional catalogue changes before using `make worker-snapshots`.
When changing Look's workflow, update the reader SKILL.md and check that
the MCP resource still matches it.

Add user-facing changes with `make changelog-add`. Run `make check`. Report which
checks ran and separate local results from live verification. Push and deploy only
when the owner asks. An omitted ENV targets production.
