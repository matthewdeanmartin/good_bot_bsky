# Decisions

What was decided for the Bluesky version and why. The reasoning behind the shared
parts (roles, triage, sweep, budgets) is in the
[good_bot spec](https://github.com/matthewdeanmartin/good_bot/blob/main/spec/README.md).

| # | Decision |
| --- | --- |
| B1 | **Separate product.** Bluesky and Mastodon have different people and different features, and one MCP with every tool for both is unfair to the agent. No shared package: fixes are ported by hand. |
| B2 | **No public voice, and no writing as the owner.** Same as good_bot. |
| B3 | **Ask for exact methods.** One `rpc:` scope per method. Never `transition:generic`, which can post, and never `repo:`. Check what was granted, not what was asked. |
| B4 | **Confidential OAuth client run by the Worker.** Public clients should be cut off after two weeks. So tokens never reach the browser, and the Worker must be reachable over public HTTPS to log in. |
| B5 | **The DID is the identity.** Handles are display names that follow along when they change. |
| B6 | **One seam.** `bsky/read.ts` answers a small set of paths with rows shaped like good_bot's. Ranking, triage and shift code stays network-blind and keeps its tests. |
| B7 | **Pages resume by position.** Bluesky cursors are opaque and per page. Each row knows where to continue after it, and the agent gets a short signed ref to that place. |
| B8 | **The inbox walks down from the newest item** to the last one stored, over several ticks if needed. An item with the very same millisecond as the last one counts as seen. |
| B9 | **A failing server backs off its own accounts only.** Accounts can live on different servers. |
| B10 | **Owner settings fail closed.** If muted words and labels cannot be read, no posts are returned. |
| B11 | **Chat copies go first.** Bluesky chats have no CC, so the owner is told before anyone else is written to. |
| B12 | **Only the newest message of each chat is collected per tick**, as on Mastodon. Several quick messages show as one. |
| B13 | **No optional write permissions yet.** good_bot offers likes, mutes, follows and lists as opt-ins, but nothing uses them. Add each one with the feature that needs it. |

The MCP endpoints serve per-request discovery and tool calls on protocol `2026-07-28`. Older clients can use their existing initialize handshake.

## Next

1. A live trial: deploy to staging, sign in, connect a disposable account, check the
   consent screen and a token refresh.
2. The courier with two disposable accounts.
3. Proposals: Dot suggests a follow, like or mute and the owner approves it.
