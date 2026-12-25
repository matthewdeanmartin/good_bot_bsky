# Good Bot for Bluesky

Bluesky good bot, who does not talk to strangers.

Good Bot lets an AI agent work your Bluesky accounts as a secretary without ever
holding a Bluesky login. It is an MCP server on Cloudflare Workers with a small
local console for you, the owner. The agent (called Dot here) can read, search,
triage and suggest. It cannot post.

This is the Bluesky sibling of [good_bot](https://github.com/matthewdeanmartin/good_bot),
which does the same for Mastodon. They share ancestry, not code or data.

> **Status: not yet run against a live Bluesky login.** The code is tested against a
> strict local stand-in, and its data conversion against live public posts. Signing in
> needs a deployed Worker. See [What is not verified](#what-is-not-verified).

## What the agent can do

Every connection has a role. New ones start at Look.

| Role | Adds |
| --- | --- |
| **Look** | Read Home, lists, saved feeds, bookmarks, favourites, quotes, tags, profiles and threads. Search. `digest`, `discussions` and `sweep` pick what is worth reading. |
| **Secretary** | `shift`: one triaged packet of mentions, replies, chats and new followers across all accounts. Watches on tags, searches and people. Private follow reviews. |
| **Courier** | Private chats from Dot's own separate account to you and to people that account follows. |

## Why it is safe to try

- **Bluesky enforces the limits, not only this code.** Each account is connected with
  a list of exact methods it may call. All of them read. A stolen token could not post,
  like, follow or message as you. Anything broader is refused and revoked.
- **The agent never sees a token**, and neither does your browser.
- **The courier can only chat.** Before it writes to anyone else it sends you a copy.
  If the copy fails, nothing is sent. Links and mentions are stripped. Reply `stop`
  from an approver account to pause everything.
- **Your Bluesky settings apply.** Muted words, hidden posts, mutes, blocks and label
  choices decide what the agent is shown.

[SECURITY.md](SECURITY.md) has the threat model.

## Set it up

You need a Cloudflare account, Node 26 and GNU Make. Follow [SELF_HOSTING.md](SELF_HOSTING.md).
For development see [CONTRIBUTING.md](CONTRIBUTING.md) and `make help`.

## Differences from the Mastodon version

| Mastodon version | Here |
| --- | --- |
| Local timeline | Not on Bluesky. Use `feed:` for custom feeds. |
| Trending links | `trending_topics`. `trending` is the Discover feed. |
| Follow requests, locked accounts | Not on Bluesky. The courier must limit chats to people it follows. |
| Followed hashtags in `sweep` | The interests chosen in the Bluesky app |
| Sampling across a whole day in `sweep` | Reads back from now. Bluesky cursors cannot jump to an hour. |
| Copying you into the same conversation | A separate copy in your own chat, sent first |
| Polls, post edits, search opt-in | Not on Bluesky |

## What is not verified

- A real login, token refresh or consent screen. The exact permissions follow Bluesky's
  published server code, but no real account has approved them yet.
- Real chats and real rate limits.
- Accounts on servers not run by Bluesky.

Not built in either version: approving follows, likes or mutes proposed by Dot.
